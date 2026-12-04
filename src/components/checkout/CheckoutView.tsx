"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  LuShieldCheck,
  LuLoaderCircle,
  LuTriangleAlert,
  LuMinus,
  LuPlus,
  LuPartyPopper,
  LuNotebookPen,
  LuStethoscope,
  LuChevronRight,
  LuPackageX,
  LuCalendarClock,
  LuTicket,
} from "react-icons/lu";
import { useLanguage } from "@/context/LanguageContext";
import { Container, Button, Input, buttonVariants, cn } from "@/components/ui";
import OrderSummary from "./OrderSummary";
import ShippingForm, { type ShippingFormValues } from "./ShippingForm";
import PaymentMethod from "./PaymentMethod";
import PayModeSelector from "./PayModeSelector";
import CheckoutSuccess from "./CheckoutSuccess";
import CollegePicker from "@/components/auth/CollegePicker";
import {
  checkoutBook,
  fetchBook,
  fetchCheckoutOptions,
  fetchColleges,
  fetchCourse,
  fetchGatewayStatus,
  fetchMe,
  fetchPaymentSettings,
  getStoredUser,
  getToken,
  payForCourse,
  submitBookCod,
  submitBookManual,
  submitCourseManual,
  validateBookCoupon,
  type AppliedCoupon,
  type OrderCollegeInput,
  saveIncompleteOrder,
} from "./checkoutApi";
import { quoteDelivery } from "./deliveryCharge";
import ManualPaymentDetails from "./ManualPaymentDetails";
import Celebration from "./Celebration";
import { LEGAL_PAGES } from "@/config/business";
import {
  getAvailability,
  preferredGateway,
  resolvePayMode,
  type GatewayId,
  type GatewayStatus,
} from "./paymentOptions";
import {
  CheckoutBook,
  CheckoutCourse,
  CheckoutOptions,
  CheckoutStep,
  CheckoutType,
  CollegeOption,
  ManualChannel,
  ManualDetails,
  OrderResult,
  PayMode,
  PaymentSettings,
  PreOrderInfo,
  ShippingAddress,
  SuccessResult,
  effectiveCoursePrice,
  formatReleaseDate,
  formatTk,
  quantityDiscountFor,
} from "./types";
import { upazilasOf } from "./bdGeoData";
import { freeDeliveryFor, priceBook, resolveOffers } from "@/lib/bookOffers";
import { trackOncePerSession, trackPurchase } from "@/lib/metaPixel";

// How many copies of an unprinted book one buyer may pre-order.
//
// A pre-order has no stock to cap the stepper against, and an uncapped stepper
// on a book that does not exist yet is how a mis-tap becomes a 200-copy order
// the shop has to unwind by hand. Bulk buyers phone the shop.
const PREORDER_MAX_QTY = 10;

// What the buyer is agreeing to when they tick the box. Not all four policies:
// the delivery timeline is stated inside the terms and is linked from the
// footer, and a consent line with four links stops being read at all. These
// three are the ones a payment gateway's review expects to see accepted before
// money moves — what is being sold, what happens to their data, and how they
// get it back.
const CONSENT_POLICIES = ["terms-and-conditions", "refund-policy", "privacy-policy"] as const;

type Phase = "loading" | "notfound" | "ready" | "processing" | "success";

/** What a tap on the confirm button found still missing, in the order asked. */
type MissingStep = "address" | "college" | "session" | "payment" | "consent";

/**
 * The academic sessions a buyer picks from (24 Oct 2026). Newest last; the
 * value is what every order screen shows.
 */
const SESSIONS = [
  { value: "25-26", bn: "25-26 (1st year)", en: "25-26 (1st year)" },
  { value: "24-25", bn: "24-25 (2nd year)", en: "24-25 (2nd year)" },
];

// A Bangladeshi mobile, however it is typed — the same test the server applies
// (order.service normalizeBdMobile) after stripping spaces and dashes.
const BD_MOBILE = /^(?:\+?88)?01[3-9]\d{8}$/;
const isBdMobile = (v?: string) => BD_MOBILE.test(String(v || "").replace(/[\s-]/g, ""));
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export default function CheckoutView() {
  const { isBengali } = useLanguage();
  const bn = isBengali ? "hind-siliguri" : "";
  const router = useRouter();
  const searchParams = useSearchParams();

  const type = (searchParams.get("type") as CheckoutType | null) ?? null;
  const id = searchParams.get("id");
  const slug = searchParams.get("slug");

  const [phase, setPhase] = useState<Phase>("loading");
  const [course, setCourse] = useState<CheckoutCourse | null>(null);
  const [book, setBook] = useState<CheckoutBook | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [step, setStep] = useState<CheckoutStep>("idle");
  const [submitError, setSubmitError] = useState("");
  const [result, setResult] = useState<SuccessResult | null>(null);
  // Deliberately unchecked on every visit, and never remembered: consent has to
  // be given for the order being placed now, not inherited from a previous one.
  const [agreed, setAgreed] = useState(false);
  // What the last tap on the confirm button found missing. Each item drops off
  // the list by itself as it is fixed (the red fields corrected, a college
  // picked, the box ticked).
  const [missingSteps, setMissingSteps] = useState<MissingStep[]>([]);

  // ── Pay now vs pay the courier, and where the parcel is going ─────────────
  const [payMode, setPayMode] = useState<PayMode>("cod");
  // The buyer's medical college — picked on this form, by anyone, account or
  // not. A listed college fills the address and may carry its own delivery
  // rate; a typed name (college not in the list) does neither.
  const [colleges, setColleges] = useState<CollegeOption[]>([]);
  const [college, setCollege] = useState<CollegeOption | null>(null);
  const [collegeName, setCollegeName] = useState("");
  const [collegeError, setCollegeError] = useState("");
  // "Deliver to my medical college": only when the buyer ticks it does a
  // listed college fill the address below; otherwise they write their own
  // (asked for 17 Oct 2026 — the college used to fill it for everyone).
  const [toCollege, setToCollege] = useState(false);
  // A signed-in buyer's college from their profile, matched to the directory
  // once it has loaded.
  const [profileCollege, setProfileCollege] = useState<{ id?: string; name?: string } | null>(null);
  const [options, setOptions] = useState<CheckoutOptions | null>(null);

  // ── Coupon (books) — stacks on top of the book's own offers ───────────────
  const [couponInput, setCouponInput] = useState("");
  const [appliedCoupon, setAppliedCoupon] = useState<AppliedCoupon | null>(null);
  const [couponErr, setCouponErr] = useState("");
  const [couponBusy, setCouponBusy] = useState(false);
  // The academic session (24 Oct 2026) — required for a printed book.
  const [session, setSession] = useState("");
  // The delivery note stays a closed link until wanted.
  const [noteOpen, setNoteOpen] = useState(false);

  // Which hosted checkouts the server holds credentials for. Stays null until the
  // answer arrives (and if it never does), which reads as "no gateway" everywhere
  // downstream — so a slow or failing config call degrades to today's checkout
  // instead of blocking the buyer.
  const [gateways, setGateways] = useState<GatewayStatus | null>(null);
  const [gatewayId, setGatewayId] = useState<GatewayId>("bkash");

  // ── Manual payment (bKash/Rocket/Nagad) state ─────────────────────────────
  const [settings, setSettings] = useState<PaymentSettings | null>(null);
  const [details, setDetails] = useState<ManualDetails>({
    channel: "bkash",
    transactionId: "",
    senderNumber: "",
    sentAt: "",
    note: "",
  });
  const [manualErrors, setManualErrors] = useState<
    Partial<Record<"transactionId" | "senderNumber" | "sentAt", string>>
  >({});
  const channel = details.channel;
  const setChannel = (c: ManualChannel) => setDetails((d) => ({ ...d, channel: c }));
  const patchDetails = (patch: Partial<ManualDetails>) => {
    setDetails((d) => ({ ...d, ...patch }));
    setManualErrors({});
  };

  const S = useMemo(() => (isBengali ? BN : EN), [isBengali]);
  const deliveryNote =
    !isBengali && options?.deliveryNoteEn?.trim() ? options.deliveryNoteEn : options?.deliveryNote;

  // Channels the admin has configured a receiving number for.
  const availableChannels = useMemo<ManualChannel[]>(() => {
    if (!settings) return [];
    const out: ManualChannel[] = [];
    if (settings.bkash) out.push("bkash");
    if (settings.rocket) out.push("rocket");
    if (settings.nagad) out.push("nagad");
    return out;
  }, [settings]);
  const receivingNumber = settings ? settings[channel] : "";

  // ── Derived flags ─────────────────────────────────────────────────────────
  const isBook = type === "book";
  const isCourse = type === "course";
  const isPrinted = isBook && book?.format === "printed";
  const stock = book?.stock ?? 0;
  // A pre-order is sold before the print run exists, so `stock: 0` is its normal
  // state, not a reason to refuse the sale — order.service.ts skips the stock
  // check for these lines. Gating on stock here would make every pre-order
  // unbuyable while the server was perfectly willing to take the order.
  // Pre-order MODE and its headline percent, resolved through the offers helper so
  // a book that turns pre-order on via the new offers block (not the legacy flag)
  // still shows the pre-order UI and skips the stock gate.
  const bookOffers = useMemo(() => (isBook && book ? resolveOffers(book) : null), [isBook, book]);
  const isPreOrder = !!bookOffers?.preorder.enabled;
  // The pre-order discount as shown on the badge — a percent or a fixed ৳ amount.
  const preOrderDisc = bookOffers?.preorder
    ? bookOffers.preorder.type === "fixed"
      ? formatTk(bookOffers.preorder.amount)
      : `${bookOffers.preorder.percent}%`
    : "";
  const preOrderReleaseDate = formatReleaseDate(book?.expectedReleaseDate, isBengali);
  const outOfStock = isPrinted && !isPreOrder && stock <= 0;
  const maxQty = isPreOrder ? PREORDER_MAX_QTY : Math.max(1, stock);
  // Free courses skip payment entirely (instant enroll); everything else is manual.
  const isFreeCourse = isCourse && !!course && effectiveCoursePrice(course) <= 0;
  const needsPayment = !outOfStock && !isFreeCourse;

  // What the shop can actually accept right now. The rules live in
  // paymentOptions.ts as pure functions so every combination of them is unit
  // tested — this is the code that decides whether the live manual/COD revenue
  // path stays reachable, and it is not a thing to leave as inline conditionals.
  const availability = useMemo(
    () =>
      getAvailability({
        isPrintedBook: Boolean(isPrinted),
        outOfStock,
        isFreeCourse,
        codEnabled: options?.codEnabled !== false,
        onlinePaymentEnabled: options?.onlinePaymentEnabled !== false,
        manualChannels: availableChannels,
        gateways,
      }),
    [isPrinted, outOfStock, isFreeCourse, options, availableChannels, gateways]
  );

  /**
   * This exact checkout, query string and all, for `?redirect=` on the way to
   * login. Rebuilt from the params rather than read off `window.location` so it
   * is the same string on the server and the client, and carries only the two
   * keys this page needs — never a stray token someone appended to the URL.
   */
  const backHere = `/checkout?${new URLSearchParams({
    type: String(type || ""),
    ...(slug ? { slug: String(slug) } : {}),
    ...(id ? { id: String(id) } : {}),
  }).toString()}`;

  const codAllowed = availability.cod;

  /* This page used to scroll itself to the address form on arrival, because it
     opened wherever the homepage had been left. That turned out to be a
     stylesheet bug, not a checkout one — `overflow-x: hidden` on body made body
     the scroll container, so Next's own scroll-to-top scrolled a window that
     was not the thing scrolling. Fixed at the source in globals.css; every
     page now opens at the top, which is what the shop asked for, and this page
     needs nothing special. */
  // The chosen mode, forced back to whatever is actually available.
  const effectivePayMode = resolvePayMode(payMode, availability);
  const isCod = needsPayment && effectivePayMode === "cod";
  const isGateway = needsPayment && effectivePayMode === "gateway";
  // Manual Send-Money details are only asked for on the manual path — unchanged.
  const isManual = needsPayment && effectivePayMode === "online";

  // The one place the client prices a book, through the shared offers helper the
  // server mirrors. `payingOnline` decides whether the online-payment offer is in
  // force — so choosing gateway vs COD re-prices the summary in real time. The
  // server re-computes it all at order time; this only has to agree with it.
  const payingOnline = needsPayment && effectivePayMode !== "cod";
  const bp = useMemo(
    () => (isBook && book ? priceBook(book, { online: payingOnline, quantity }) : null),
    [isBook, book, payingOnline, quantity]
  );
  const bookSubtotal = bp?.subtotal ?? 0;

  // The book's own free-delivery offer, for the way the buyer is paying now —
  // the same rule order.service applies (book.pricing → freeDeliveryApplies).
  const freeShip = useMemo(
    () => freeDeliveryFor(isBook ? book : null, { online: payingOnline }),
    [isBook, book, payingOnline]
  );

  // The coupon discount, on the product price AFTER the book's own offers — the
  // same base and formula the server uses, so the summary and the invoice agree.
  // Recomputes when the pay mode (and thus the online offer) changes the base.
  // Bulk discount — "buy N copies, get X off". Priced before the coupon and on
  // the post-offer book total, exactly as order.service does it.
  const bulk = useMemo(
    () => quantityDiscountFor(options?.quantityDiscounts, quantity, bp?.payable ?? 0),
    [options?.quantityDiscounts, quantity, bp?.payable]
  );
  const bulkDiscount = bulk?.amount ?? 0;

  const couponDiscount = useMemo(() => {
    if (!appliedCoupon || !bp) return 0;
    // Bulk comes off first, so the two together can never exceed the books.
    const base = Math.max(0, bp.payable - bulkDiscount);
    if (appliedCoupon.discountType === "percent") {
      const pct = Math.min(90, Math.max(0, Number(appliedCoupon.discountValue) || 0));
      return Math.min(Math.round((base * pct) / 100), base);
    }
    const per = Math.max(0, Number(appliedCoupon.discountValue) || 0);
    const fixed = appliedCoupon.fixedPer === "book" ? per * Math.max(1, quantity) : per;
    return Math.min(fixed, base);
  }, [appliedCoupon, bp, bulkDiscount, quantity]);

  // Total taka off (offers + bulk + coupon). Kept for the delivery-threshold
  // maths; the summary itemises it with names via discountLines below.
  const discount = (bp?.saved ?? 0) + bulkDiscount + couponDiscount;

  /**
   * "৳20 off" / "5% off" — the extra for paying now, shown above that option so
   * it is read while the choice is still being made.
   *
   * Built from the book's own online offer rather than from bp.onlineSaved,
   * because bp prices the mode currently SELECTED: once the buyer has picked
   * cash on delivery, onlineSaved is zero and the reason to switch back would
   * disappear from the screen at exactly the moment it matters.
   */
  const onlineOfferLine = useMemo(() => {
    const o = bp?.offers.online;
    const parts: string[] = [];
    if (o?.enabled) {
      if (o.type === "percent" && o.percent > 0) parts.push(S.onlineOffPct(o.percent));
      if (o.type === "fixed" && o.amount > 0) parts.push(S.onlineOffTk(o.amount));
    }
    // Free delivery kept for paying online is a reason to pick it, so it is
    // said on that option too.
    if (freeShip.enabled && freeShip.onlineOnly) parts.push(freeShip.label || S.freeShipDefault);
    return parts.length ? parts.join(" + ") : undefined;
  }, [bp, S, freeShip]);

  // Named discount rows for the summary: the headline offer, the extra online
  // offer, then the coupon. A blank admin label falls back to a default.
  const discountLines = useMemo(() => {
    if (!bp) return [] as { label: string; amount: number }[];
    const out: { label: string; amount: number }[] = [];
    if (bp.headlineSaved > 0 && bp.headline.mode !== "none") {
      out.push({
        label: bp.headline.label || S.sumOfferNames[bp.headline.mode],
        amount: bp.headlineSaved,
      });
    }
    if (bp.onlineSaved > 0) {
      out.push({
        label: bp.offers.online.label || S.sumOfferNames.online,
        amount: bp.onlineSaved,
      });
    }
    if (bulk && bulkDiscount > 0) {
      out.push({ label: bulk.label, amount: bulkDiscount });
    }
    if (couponDiscount > 0 && appliedCoupon) {
      out.push({
        label: appliedCoupon.name?.trim() || S.couponLine(appliedCoupon.code),
        amount: couponDiscount,
      });
    }
    return out;
  }, [bp, S, bulk, bulkDiscount, couponDiscount, appliedCoupon]);

  // ── Shipping form (only enforced for printed books) ───────────────────────
  const shippingSchema = useMemo(
    () =>
      z.object({
        name: z.string().trim().min(1, S.shipErrName),
        // With no account behind an order, the number is the only way back to
        // the buyer — the SMS, the courier's call, the order tracker. So it has
        // to be a real Bangladeshi mobile, checked here with the rule the
        // server enforces, so the buyer hears about a typo before pressing Pay.
        phone: z.string().refine((v) => isBdMobile(v), S.shipErrPhone),
        altPhone: z
          .string()
          .optional()
          .refine((v) => !v?.trim() || isBdMobile(v), S.shipErrAltPhone),
        email: z
          .string()
          .optional()
          .refine((v) => !v?.trim() || EMAIL_SHAPE.test(v.trim()), S.shipErrEmail),
        address: z.string().trim().min(1, S.shipErrAddress),
        // The three geography levels are now a guided cascade — division, then
        // its districts, then that district's upazilas — and the list covers
        // all of Bangladesh, so requiring all three is the whole point rather
        // than a burden. `city` is derived from the upazila at submit.
        // Not asked any more (22 Oct 2026) — filled from the college when the
        // buyer ticks "deliver to my college", otherwise empty.
        division: z.string().optional(),
        district: z.string().optional(),
        upazila: z.string().optional(),
        note: z.string().optional(),
      }),
    [S]
  );

  const {
    register,
    handleSubmit,
    reset,
    control,
    setValue,
    getValues,
    formState: { errors },
  } = useForm<ShippingFormValues>({
    resolver: zodResolver(shippingSchema),
    mode: "onSubmit",
  });

  // Where the address came from, when it did not come from the buyer. Held so
  // the form can say so, and so the notice can vanish the moment either value
  // is edited.
  const [prefilled, setPrefilled] = useState<{
    district: string;
    division: string;
    college: string;
  } | null>(null);

  // useWatch rather than watch(): watch() hands back a function the React
  // Compiler refuses to memoize, and it would opt this whole 1400-line
  // component out of compilation to read two fields.
  const districtValue = (useWatch({ control, name: "district" }) ?? "").trim();

  const upazilaValue = (useWatch({ control, name: "upazila" }) ?? "").trim();

  // ── Incomplete-order autosave (22 Oct 2026) ───────────────────────────────
  // Whatever the buyer types is kept a moment later, so the shop can call
  // someone who did not finish (admin → Incomplete Orders). Only after the
  // buyer has typed or picked something themselves — a form we prefilled from
  // their account is not them starting an order. One id per visit; the server
  // counts the visits of one phone number as attempts.
  const [touched, setTouched] = useState(false);
  const [visitId] = useState(
    () => (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `v${Date.now()}${Math.random().toString(36).slice(2, 10)}`)
  );
  const nameTyped = useWatch({ control, name: "name" }) ?? "";
  const phoneTyped = useWatch({ control, name: "phone" }) ?? "";
  const addressTyped = useWatch({ control, name: "address" }) ?? "";
  const emailTyped = useWatch({ control, name: "email" }) ?? "";

  // Delivery, priced exactly as the server prices it (deliveryCharge.ts mirrors
  // order.service), so the total never changes after Pay. The server recomputes
  // it regardless — this is display, not the source of truth.
  //
  //   free above the threshold → the college's own rate, only when the parcel
  //   goes to that college's district AND upazila → the standard charge.
  const deliveryQuote = quoteDelivery({
    isPrinted: Boolean(isPrinted) && !!options,
    standard: options?.deliveryCharge ?? 0,
    perExtraBook: options?.deliveryPerExtraBook ?? 0,
    copies: quantity,
    codExtra: options?.codExtraCharge || 0,
    isCod: effectivePayMode === "cod",
    freeAbove: options?.freeDeliveryAbove || 0,
    productTotal: bookSubtotal - discount,
    college,
    district: districtValue,
    upazila: upazilaValue,
  });
  // What delivery would cost without a coupon. The coupon is priced against
  // THIS number, so it has to exist before the waiver is applied to it.
  const deliveryBeforeCoupon = deliveryQuote.charge;

  // Tell the buyer about their college's rate while they fill the address: that
  // it applies, or that it would if the parcel went to the college's upazila.
  const collegeRate = college?.deliveryCharge;
  const collegeHasRate =
    !!isPrinted && !!college?.upazila && collegeRate !== null && collegeRate !== undefined;
  const deliveryHint = !collegeHasRate
    ? null
    : deliveryQuote.rule === "college"
      ? { applied: true, text: S.collegeRateApplied(college!.name, deliveryBeforeCoupon) }
      : deliveryQuote.rule === "standard"
        ? {
            applied: false,
            text: S.collegeRateAvailable(college!.upazila!, college!.district || "", Number(collegeRate)),
          }
        : null;
  // A free-delivery coupon zeroes the delivery ROW rather than taking the same
  // taka off the books, because that row is what the buyer checks against what
  // the rider asks for. Same rule the order service applies on create.
  // The book's own free-delivery offer waives it the same way (4 Dec 2026).
  const deliveryCharge = appliedCoupon?.freeDelivery || (isPrinted && freeShip.applies) ? 0 : deliveryBeforeCoupon;

  // ── Meta Pixel: the order form was opened ─────────────────────────────────
  // Once per tab session: a buyer who reloads the form, or leaves to sign in to
  // a course and comes back, is still one checkout.
  useEffect(() => {
    if (type === "book" && slug) trackOncePerSession("InitiateCheckout");
  }, [type, slug]);

  // ── Auth gate (courses, digital books) + item fetch ───────────────────────
  useEffect(() => {
    // A PRINTED book needs no account. Access to the book's content comes from
    // the code printed inside it, not from the order, so the order only has to
    // reach the right person — and the signup form in front of it was where
    // buyers who could not work it out gave up. A course is still enrolment
    // into an account, so it keeps the login step, and comes BACK HERE after;
    // a digital book does too, once its format is known (below).
    if (!getToken() && type !== "book") {
      router.replace(`/login?redirect=${encodeURIComponent(backHere)}`);
      return;
    }
    if (type !== "course" && type !== "book") {
      setPhase("notfound");
      return;
    }
    if (isCourse && !id) return void setPhase("notfound");
    if (isBook && !slug) return void setPhase("notfound");

    let active = true;
    setPhase("loading");
    (async () => {
      if (type === "course") {
        const c = await fetchCourse(id as string);
        if (!active) return;
        if (!c || !c._id) return setPhase("notfound");
        setCourse(c);
        setPhase("ready");
      } else {
        const b = await fetchBook(slug as string);
        if (!active) return;
        if (!b || !b._id) return setPhase("notfound");
        // A digital book is opened from the buyer's account, so it cannot be
        // bought without one — the server refuses a guest's digital order too.
        if (!getToken() && b.format !== "printed") {
          router.replace(`/login?redirect=${encodeURIComponent(backHere)}`);
          return;
        }
        setBook(b);
        // Stock only caps the quantity for a book that has been printed. A
        // pre-order's stock is 0 by definition, and clamping to it would pin
        // every pre-order to a single copy. Resolve pre-order through the offers
        // helper so the new offers.preorder toggle counts, not just the legacy flag.
        if (b.format === "printed" && !resolveOffers(b).preorder.enabled) {
          setQuantity((q) => Math.min(q, Math.max(1, b.stock ?? 1)));
        }
        setPhase("ready");
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, id, slug]);

  // Load the admin-configured receiving numbers once; default to the first
  // configured wallet.
  useEffect(() => {
    fetchPaymentSettings().then((s) => {
      setSettings(s);
      const avail: ManualChannel[] = [];
      if (s.bkash) avail.push("bkash");
      if (s.rocket) avail.push("rocket");
      if (s.nagad) avail.push("nagad");
      if (avail.length) {
        setDetails((d) => (avail.includes(d.channel) ? d : { ...d, channel: avail[0] }));
      }
    });
  }, []);

  // Delivery rates and which payment methods the shop accepts.
  useEffect(() => {
    fetchCheckoutOptions().then((o) => {
      if (!o) return;
      setOptions(o);
      // Land on whichever method is actually on, preferring COD — it is what
      // most buyers here expect, and it needs no wallet setup to work. With COD
      // off, the hosted gateway is the only way to pay (the manual flow is gone).
      if (o.codEnabled === false) setPayMode("gateway");
    });
  }, []);

  // Which hosted gateways are configured. Note what does NOT happen here: the
  // default pay mode is left alone. Buyers land on cash-on-delivery today and
  // they still do — a gateway becoming available adds a card to the list, it does
  // not quietly move anyone onto a different way of paying.
  useEffect(() => {
    fetchGatewayStatus().then((g) => {
      if (!g) return;
      setGateways(g);
      setGatewayId(g.bkash.configured ? "bkash" : g.sslcommerz.configured ? "sslcommerz" : "bkash");
    });
  }, []);

  // A digital book or a course has no cash-on-delivery — move to the gateway.
  // Guarded on the book being LOADED: while it is still fetching, `book` is null
  // and isPrinted reads false, and firing then would flip a printed book's
  // default off COD before its format even arrives.
  useEffect(() => {
    const bookStillLoading = isBook && !book;
    if (!bookStillLoading && !isPrinted && payMode === "cod") setPayMode("gateway");
  }, [isBook, book, isPrinted, payMode]);

  // Prefill the shipping form from what the shop already knows about the buyer.
  //
  // Two sources in this order on purpose: the stored user gives name and phone
  // with no round trip, so the form is never blank while a request is in
  // flight; /auth/me then supplies the district and division snapshotted from
  // the medical college chosen at signup. Only the geography is ever guessed —
  // the street address is left empty, because a student's college is very often
  // not where they want a parcel sent.
  useEffect(() => {
    if (!isPrinted) return;
    let active = true;
    // The stored record is parsed JSON, so its type is whatever TS inferred
    // from other call sites — which does not include the WhatsApp number this
    // form now prefers. Name the fields this one reads.
    const u = getStoredUser() as {
      firstName?: string;
      lastName?: string;
      name?: string;
      phoneNumber?: string;
      whatsappNumber?: string;
    } | null;
    reset({
      name: u ? `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || u.name || "" : "",
      // Phone fills from the stored record now and, a moment later, from
      // /auth/me. WhatsApp first in both, so the field never briefly shows a
      // different number and then changes under the buyer's eyes.
      phone: (u?.whatsappNumber ?? u?.phoneNumber ?? "") as string,
      altPhone: "",
      email: "",
      address: "",
      division: "",
      district: "",
      upazila: "",
      note: "",
    });
    // A guest has no profile: the form simply starts empty.
    void fetchMe().then((me) => {
      if (!active || !me) return;
      // Never overwrite something the buyer has already typed while this call
      // was in flight.
      const current = getValues();

      // The profile's college, matched to the directory when it loads (see the
      // effect below) — which is what fills the address and prices delivery.
      if (me.medicalCollege || me.medicalCollegeName) {
        setProfileCollege({ id: me.medicalCollege, name: (me.medicalCollegeName ?? "").trim() });
      }
      if (me.email && !(current.email ?? "").trim()) setValue("email", me.email);

      // Contact: the WhatsApp number the student signed up with, first.
      //
      // It used to be phoneNumber first and only "when the field is still
      // empty" — and both halves were wrong. The shop's rule is that the
      // WhatsApp number is THE number: it is what a student actually answers,
      // it is where the order texts go, and it is the one they gave on
      // purpose. And the emptiness guard, meant to protect what the buyer had
      // typed while this call was in flight, was instead protecting whatever
      // the browser had autofilled a moment earlier — which is how an order
      // reached us carrying an office number nobody at the shop recognised.
      //
      // So it is set outright. This resolves within a second of the form
      // mounting, long before anyone finishes typing a number, and the field
      // stays editable afterwards for the buyer who genuinely wants the parcel
      // called through to somebody else.
      const contact = (me.whatsappNumber || me.phoneNumber || "").trim();
      if (contact) setValue("phone", contact);

      // The profile's district is NOT copied in any more (22 Oct 2026): the
      // geography fields are hidden, and a guessed district would price the
      // college's own delivery rate for a parcel going somewhere else.
    });
    return () => {
      active = false;
    };
  }, [isPrinted, reset, setValue, getValues]);

  // The college directory, for printed books — it is what the picker lists and
  // what a college's own delivery rate comes from.
  useEffect(() => {
    if (!isPrinted) return;
    let active = true;
    void fetchColleges().then((list) => {
      if (active) setColleges(list);
    });
    return () => {
      active = false;
    };
  }, [isPrinted]);

  /**
   * Choose a college — from the picker, or from the buyer's profile.
   *
   * A listed college fills the address with where its campus is: division,
   * district and upazila, parent first so each select already has the options
   * the child value belongs to. The buyer can change any of them afterwards;
   * the college's own delivery rate simply stops applying if they do.
   */
  const pickCollege = (picked: CollegeOption | null, typed = "", fill = toCollege) => {
    setTouched(true);
    setCollege(picked);
    setCollegeName(picked ? "" : typed);
    setCollegeError("");
    if (picked && fill) fillFromCollege(picked);
    else if (!picked && prefilled?.college) {
      setValue("division", "");
      setValue("district", "");
      setValue("upazila", "");
      setPrefilled(null);
    }
  };

  /** The college's campus as the delivery address: geography + its name. */
  const fillFromCollege = (picked: CollegeOption) => {
    const division = (picked.division ?? "").trim();
    const district = (picked.district ?? "").trim();
    if (!division || !district) return;
    const upazila = (picked.upazila ?? "").trim();
    setValue("division", division);
    setValue("district", district);
    setValue("upazila", upazila && upazilasOf(division, district).includes(upazila) ? upazila : "");
    setValue("address", picked.name);
    setPrefilled({ division, district, college: picked.name });
  };

  /** The tick box: fill from the college now, or hand the address back. */
  const chooseCollegeAddress = (on: boolean) => {
    setToCollege(on);
    if (on) {
      if (college) fillFromCollege(college);
      return;
    }
    // Unticked: clear only what the college filled in, so the buyer writes
    // their own address.
    if (prefilled?.college) {
      setValue("division", "");
      setValue("district", "");
      setValue("upazila", "");
      setValue("address", "");
      setPrefilled(null);
    }
  };

  // A signed-in buyer's profile college, once both it and the directory are in.
  // Only while nothing has been chosen on this form yet — a pick made in the
  // meantime is the buyer's decision and stands.
  useEffect(() => {
    if (!profileCollege || !colleges.length) return;
    const match =
      colleges.find((c) => profileCollege.id && c._id === profileCollege.id) ||
      colleges.find((c) => profileCollege.name && c.name === profileCollege.name);
    setProfileCollege(null);
    // A profile naming a college the directory does not list is left for the
    // buyer to pick or type — the picker has no way to show a name it cannot
    // find, and a requirement met invisibly is worse than asking again.
    if (match && !college && !collegeName.trim()) pickCollege(match);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileCollege, colleges]);

  // Saved 1.2 s after the last change, and only while the form is open: the
  // moment the order is being placed the pending save is dropped (the server
  // marks the contact ordered itself).
  useEffect(() => {
    if (!touched || !isPrinted || phase !== "ready") return;
    const t = setTimeout(() => {
      saveIncompleteOrder({
        sessionId: visitId,
        name: nameTyped,
        phone: phoneTyped,
        email: emailTyped,
        address: addressTyped,
        collegeName: college?.name || collegeName,
        college: college?._id,
        bookSlug: slug,
        quantity,
        payMode: effectivePayMode,
        couponCode: appliedCoupon?.code,
      });
    }, 1200);
    return () => clearTimeout(t);
  }, [touched, isPrinted, phase, visitId, nameTyped, phoneTyped, emailTyped, addressTyped, college, collegeName, slug, quantity, effectivePayMode, appliedCoupon]);

  // ── Run the end-to-end flow (A: course, B: book) ──────────────────────────
  const validateManual = (): boolean => {
    const e: typeof manualErrors = {};
    if (!details.transactionId.trim()) e.transactionId = S.manualErrTxn;
    if (!details.senderNumber.trim()) e.senderNumber = S.manualErrSender;
    if (!details.sentAt) e.sentAt = S.manualErrSentAt;
    setManualErrors(e);
    return Object.keys(e).length === 0;
  };

  // Validate the typed code against the current post-offer price and apply it.
  // The server re-checks on create, so this is a preview that cannot be forged.
  const applyCoupon = async (typed?: string) => {
    const code = (typed ?? couponInput).trim();
    if (!code || !bp) return;
    setCouponBusy(true);
    setCouponErr("");
    try {
      // Priced against the same two facts the order will be priced against, so
      // a COD-only code or a free-delivery code answers here exactly as it will
      // at the last click. Without them the preview says yes and the order says
      // no, which reads as a broken checkout rather than a rule.
      const c = await validateBookCoupon(code, bp.payable, S.couponInvalid, {
        paymentMethod: effectivePayMode === "cod" ? "cod" : "online",
        deliveryCharge: deliveryBeforeCoupon,
        // A guest's "one use per buyer" is their phone number.
        phone: (getValues("phone") ?? "").trim() || undefined,
        quantity,
      });
      setAppliedCoupon(c);
      setCouponInput("");
    } catch (e) {
      setAppliedCoupon(null);
      const msg = e instanceof Error ? e.message : S.couponInvalid;
      setCouponErr(msg === "__NETWORK__" ? S.network : msg);
    } finally {
      setCouponBusy(false);
    }
  };
  // ?coupon=CODE — the landing page's "আজকের কুপন" pop-up sends the buyer here
  // with its code. Applied once, as soon as there is a price to apply it to;
  // after that it is an ordinary applied coupon the buyer can remove.
  const couponFromLink = searchParams.get("coupon");
  const couponLinkTried = useRef(false);
  useEffect(() => {
    if (!couponFromLink || couponLinkTried.current || !bp || appliedCoupon) return;
    // Marked tried inside the timer: a re-render that cancels it must leave
    // the next run free to try again.
    const t = setTimeout(() => {
      couponLinkTried.current = true;
      void applyCoupon(couponFromLink);
    }, 0);
    return () => clearTimeout(t);
    // applyCoupon reads the current price itself; re-running on it would retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [couponFromLink, bp, appliedCoupon]);

  const removeCoupon = () => {
    setAppliedCoupon(null);
    setCouponErr("");
    setCouponInput("");
  };

  // The confirm button's list of what is missing, less whatever has been fixed
  // since the tap. After that tap the form re-checks each field as it changes,
  // so no errors left means every red field has been corrected.
  const stillMissing = missingSteps.filter(
    (step) =>
      !(step === "address" && Object.keys(errors).length === 0) &&
      !(step === "consent" && agreed) &&
      !(step === "college" && (college || collegeName.trim())) &&
      !(step === "session" && session)
  );
  const collegeMissing = stillMissing.includes("college");
  const sessionMissing = stillMissing.includes("session");
  const consentMissing = stillMissing.includes("consent");

  // The college as the order API takes it: a listed one by id, else the typed name.
  // The session rides along with it into the order body.
  const collegeInput: OrderCollegeInput | undefined = college
    ? { medicalCollege: college._id, ...(session ? { session } : {}) }
    : collegeName.trim()
      ? { medicalCollegeName: collegeName.trim(), ...(session ? { session } : {}) }
      : session
        ? { session }
        : undefined;

  // This visit ordered: whatever the autosave kept is not an incomplete order.
  const markVisitOrdered = (orderNumber?: string) =>
    saveIncompleteOrder({ sessionId: visitId, done: true, orderNumber });

  const runCheckout = async (shipping?: ShippingAddress) => {
    // A course or a digital book needs an account, and the session may have
    // expired between opening the page and pressing the button — same return
    // path, so signing in again lands back here. A printed book is ordered with
    // or without one.
    if (!getToken() && !(type === "book" && isPrinted)) {
      return router.replace(`/login?redirect=${encodeURIComponent(backHere)}`);
    }
    setSubmitError("");
    setStep("creating");
    setPhase("processing");
    try {
      if (type === "course" && course) {
        if (isFreeCourse) {
          // Free course → instant enrollment, no manual payment.
          const r = await payForCourse({
            course,
            method: "bkash",
            onProgress: setStep,
            genericErr: S.genericErr,
          });
          setResult({
            kind: "course",
            courseTitle: course.title,
            reference: r.reference,
            method: r.method,
            amount: r.amount,
          });
        } else {
          const r = await submitCourseManual({
            course,
            details,
            onProgress: setStep,
            genericErr: S.genericErr,
          });
          setResult({
            kind: "manual",
            itemKind: "course",
            title: course.title,
            reference: r.reference,
            amount: r.amount,
            channel: details.channel,
          });
        }
      } else if (type === "book" && book) {
        // The order the server sends back is the truth about what was charged.
        // The ship promise is not on it at all — the note and the date are copy
        // that only ever lived on the Book — so it is read from there, gated on
        // the server's own verdict. `?? isPreOrder` covers an order document
        // written before the field existed: falling back to what the page was
        // showing beats silently dropping the one thing a pre-order buyer wants
        // to know.
        const preOrderFor = (o: OrderResult): PreOrderInfo | undefined =>
          (o.isPreOrder ?? isPreOrder)
            ? { note: book.preOrderNote, expectedReleaseDate: book.expectedReleaseDate }
            : undefined;

        if (isGateway) {
          // Hosted checkout. On a real gateway this navigates away and never
          // comes back — the order is settled by the gateway's server-to-server
          // callback, so the buyer closing the tab mid-payment still produces a
          // paid order. The success screen is reached via /payment/return.
          const chosen = availability.gatewayOptions.includes(gatewayId)
            ? gatewayId
            : preferredGateway(availability);
          if (!chosen) throw new Error(S.genericErr);
          const live = Boolean(gateways?.[chosen]?.configured);

          const res = await checkoutBook({
            book,
            quantity,
            method: chosen,
            isLiveGateway: live,
            shippingAddress: shipping,
            couponCode: appliedCoupon?.code,
            college: collegeInput,
            onProgress: (s: CheckoutStep) => {
              setStep(s);
              // "paying" comes once the order exists, before the gateway page.
              if (s === "paying") markVisitOrdered();
            },
            genericErr: S.genericErr,
          });

          if (res.redirected) return; // leaving the page; keep the spinner up
          // A real gateway's Purchase is counted on /payment/return instead.
          trackPurchase(res.order);
          setResult({ kind: "book", order: res.order, preOrder: preOrderFor(res.order) });
        } else if (isCod) {
          // Nothing is paid now — the order is placed and the courier collects.
          const order = await submitBookCod({
            book,
            quantity,
            shippingAddress: shipping as ShippingAddress,
            couponCode: appliedCoupon?.code,
            college: collegeInput,
            onProgress: setStep,
            genericErr: S.genericErr,
          });
          // Placed is the purchase for cash on delivery: nothing more happens on
          // this site before the courier collects.
          trackPurchase(order);
          markVisitOrdered(order.orderNumber);
          setResult({
            kind: "cod",
            title: book.title,
            reference: order.orderNumber,
            orderId: order._id,
            amount: order.total,
            deliveryCharge: order.deliveryCharge ?? 0,
            supportPhone: options?.supportPhone,
            deliveryNote,
            preOrder: preOrderFor(order),
          });
        } else {
          const order = await submitBookManual({
            book,
            quantity,
            details,
            shippingAddress: shipping,
            couponCode: appliedCoupon?.code,
            college: collegeInput,
            onProgress: setStep,
            genericErr: S.genericErr,
          });
          trackPurchase(order);
          markVisitOrdered(order.orderNumber);
          setResult({
            kind: "manual",
            itemKind: "book",
            title: book.title,
            reference: order.orderNumber,
            orderId: order._id,
            amount: order.total,
            channel: details.channel,
            isPrintedBook: order.deliveryType !== "digital",
            preOrder: preOrderFor(order),
          });
        }
      } else {
        throw new Error(S.genericErr);
      }
      setStep("done");
      setPhase("success");
      if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : S.genericErr;
      setSubmitError(msg === "__NETWORK__" ? S.network : msg);
      setStep("idle");
      setPhase("ready");
    }
  };

  /**
   * Take the buyer to the first thing still missing.
   *
   * On a phone the confirm button is a long scroll below the address, so a red
   * line under an empty field is off screen: the button looked dead, and buyers
   * gave up ("it goes up to there and then does nothing"). Waits a moment for
   * the error marks to render, then scrolls to the first one in page order —
   * a field marked aria-invalid, the college picker or the consent box — and
   * puts the cursor in it.
   */
  const revealFirstProblem = () => {
    window.setTimeout(() => {
      const target = document.querySelector<HTMLElement>(
        '[data-checkout-form] [aria-invalid="true"], [data-checkout-missing="true"]'
      );
      if (!target) return;
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      const focusable = target.matches("input, select, textarea, button")
        ? target
        : target.querySelector<HTMLElement>("input, select, textarea, button");
      focusable?.focus({ preventScroll: true });
    }, 60);
  };

  const onConfirm = async () => {
    if (outOfStock) return;
    setSubmitError("");

    // Checked here rather than by disabling the button: a disabled button on a
    // phone looks like a broken one, and says nothing about what is missing.
    // Everything is checked in one tap, so every gap is marked at once.
    if (isManual && availableChannels.length === 0) {
      setSubmitError(S.manualNotConfigured);
      return;
    }
    const missing: MissingStep[] = [];
    if (isPrinted) {
      // The address (react-hook-form) and the college, which is its own widget.
      // handleSubmit, not trigger(): only a submit switches the form (mode
      // "onSubmit") to re-checking a field as it is typed, so a red mark clears
      // the moment it is fixed instead of staying red until the next tap.
      let addressOk = false;
      await handleSubmit(() => {
        addressOk = true;
      })();
      if (!addressOk) missing.push("address");
      if (!college && !collegeName.trim()) {
        setCollegeError(S.shipErrCollege);
        missing.push("college");
      }
      if (!session) missing.push("session");
    }
    // Wallet details are only required on the MANUAL path — a cash-on-delivery
    // buyer has no transaction id to give (demanding one was what made COD
    // impossible to actually complete), and a hosted-gateway buyer has not paid
    // yet, so there is nothing for them to copy down either.
    if (isManual && !validateManual()) missing.push("payment");
    if (!agreed) missing.push("consent");

    setMissingSteps(missing);
    if (missing.length > 0) {
      revealFirstProblem();
      return;
    }

    if (isPrinted) {
      // Gate the flow behind a valid shipping address. Blank geo fields are
      // dropped rather than sent as "".
      void handleSubmit((vals) =>
        runCheckout({
          ...vals,
          altPhone: vals.altPhone?.trim() || undefined,
          email: vals.email?.trim() || undefined,
          division: vals.division?.trim() || undefined,
          district: vals.district?.trim() || undefined,
          upazila: vals.upazila?.trim() || undefined,
          // city carries the upazila: the server still requires a city and the
          // order alert prints it, and the upazila is the most local unit we
          // have. See order.interface.ts.
          city: vals.upazila?.trim() || vals.district?.trim() || vals.address.trim(),
        })
      )();
    } else {
      void runCheckout();
    }
  };

  // ── Render: loading ───────────────────────────────────────────────────────
  if (phase === "loading") return <CheckoutSkeleton bn={bn} S={S} />;

  // ── Render: not found / bad params ────────────────────────────────────────
  if (phase === "notfound") {
    return (
      <main className="py-16 sm:py-24">
        <Container>
          <div className="mx-auto max-w-md rounded-2xl border border-border bg-card px-6 py-14 text-center shadow-soft">
            <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary-soft text-primary">
              <LuStethoscope className="text-3xl" />
            </div>
            <h1 className={cn("font-heading text-2xl font-bold text-foreground", bn)}>
              {S.notFoundTitle}
            </h1>
            <p className={cn("mx-auto mt-2 max-w-sm text-sm text-muted-foreground", bn)}>
              {S.notFoundText}
            </p>
            <div className="mt-6 flex flex-col justify-center gap-3 sm:flex-row">
              <Link href="/courses" className={cn(buttonVariants({ variant: "primary" }), bn)}>
                {S.browseCourses}
              </Link>
              <Link href="/books" className={cn(buttonVariants({ variant: "outline" }), bn)}>
                {S.browseBooks}
              </Link>
            </div>
          </div>
        </Container>
      </main>
    );
  }

  // ── Render: success ───────────────────────────────────────────────────────
  if (phase === "success" && result) {
    return (
      <main className="py-10 sm:py-14">
        <Container>
          <CheckoutSuccess
            result={result}
            L={successLabels(S, bn)}
            // Decided at render: a guest has no "my orders" page to be sent to.
            isGuest={!getToken()}
            phone={(getValues("phone") ?? "").trim()}
          />
        </Container>
      </main>
    );
  }

  // ── Render: checkout form ─────────────────────────────────────────────────
  const processing = phase === "processing";

  // The short checkout (22 Oct 2026, the shop's list): the title with the
  // number of books beside it, two pay tabs, four address fields, then the
  // coupon link, the button, and the summary under it. Everything that only
  // explained things — "secure checkout", "how cash on delivery works", the
  // stock count, a back link — is gone.
  return (
    <main className="py-5 sm:py-10" onInputCapture={() => setTouched(true)}>
      <Container>
        {/* Title, and how many books on the same line */}
        <div className="mb-4 flex items-center justify-between gap-3 sm:mb-6">
          <h1 className={cn("whitespace-nowrap font-heading text-lg font-bold tracking-tight text-foreground sm:text-3xl", bn)}>
            {isBook ? S.title : S.titleCourse}
          </h1>
          {isPrinted && !outOfStock && (
            <div className="flex shrink-0 items-center gap-2">
              <span className={cn("text-xs font-semibold text-muted-foreground sm:text-sm", bn)}>{S.qtyHeading}</span>
              <QuantityStepper
                value={quantity}
                min={1}
                max={maxQty}
                onChange={setQuantity}
                disabled={processing}
                label={S.qtyHeading}
              />
            </div>
          )}
        </div>

        {/* One column on a phone (fill, then confirm); two on a desktop with
            the coupon, button and summary held beside the form. minmax(0,1fr),
            not a bare grid: an implicit column grows to its widest content and
            pushed the form past a 320px screen. */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,370px)] lg:gap-8">
          {/* data-checkout-form marks where a tap on the confirm button looks
              for fields still marked invalid. */}
          <div className="space-y-4" data-checkout-form>
            {/* Pre-order — said first, because "this book does not exist yet"
                changes what the buyer is agreeing to. */}
            {isPreOrder && (
              <div className="flex items-start gap-2.5 rounded-2xl border border-coral/30 bg-coral/10 px-4 py-3">
                <LuCalendarClock className="mt-0.5 shrink-0 text-lg text-coral" />
                <div className="min-w-0">
                  <p className={cn("text-sm font-bold text-coral", bn)}>{S.preOrderBadge(preOrderDisc)}</p>
                  <p className={cn("text-xs text-foreground", bn)}>
                    {book?.preOrderNote?.trim() || S.preOrderFallback}
                    {preOrderReleaseDate && <> · <b>{S.preOrderShipOn(preOrderReleaseDate)}</b></>}
                  </p>
                </div>
              </div>
            )}

            {/* Pay the courier, or pay now */}
            {needsPayment && (
              <PayModeSelector
                value={effectivePayMode}
                onChange={setPayMode}
                codAllowed={codAllowed}
                gatewayAllowed={availability.gateway}
                onlineOfferLine={onlineOfferLine}
                codReason={isBook && !isPrinted ? S.codDigitalOnly : undefined}
                disabled={processing}
                bn={bn}
                S={payModeLabels(S)}
              />
            )}

            {/* Where the parcel goes (printed books only) */}
            {isPrinted && !outOfStock && (
              <>
                <ShippingForm
                  register={register}
                  errors={errors}
                  bn={bn}
                  S={shippingLabels(S)}
                  sessionSlot={
                    <div
                      data-checkout-missing={sessionMissing ? "true" : undefined}
                      className={cn("flex flex-wrap items-center gap-2 rounded-xl", sessionMissing && "ring-2 ring-coral/40")}
                    >
                      <span className={cn("text-sm font-medium text-foreground", bn)}>Session</span>
                      <div className="grid flex-1 grid-cols-2 gap-2" role="radiogroup" aria-label="Session">
                        {SESSIONS.map((o) => (
                          <button
                            key={o.value}
                            type="button"
                            role="radio"
                            aria-checked={session === o.value}
                            onClick={() => { setSession(o.value); setTouched(true); }}
                            className={cn(
                              "whitespace-nowrap rounded-lg border px-1.5 py-1.5 text-[11px] font-semibold transition-colors sm:text-sm",
                              session === o.value
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border bg-background text-foreground hover:border-primary/50"
                            )}
                          >
                            {isBengali ? o.bn : o.en}
                          </button>
                        ))}
                      </div>
                    </div>
                  }
                  collegeSlot={
                    <div data-checkout-missing={collegeMissing ? "true" : undefined}>
                      <CollegePicker
                        value={college}
                        customName={collegeName}
                        onChange={(picked: CollegeOption | null, typed: string) => pickCollege(picked, typed)}
                        bengali={isBengali}
                        error={collegeError || undefined}
                        label={S.shipCollege}
                        placeholder={S.shipCollegePh}
                      />
                      <label className={cn("mt-2 flex cursor-pointer items-center gap-2 text-sm text-foreground", bn)}>
                        <input
                          type="checkbox"
                          checked={toCollege}
                          onChange={(e) => chooseCollegeAddress(e.target.checked)}
                          className="h-4 w-4 shrink-0 accent-primary"
                        />
                        {S.shipToCollege}
                      </label>
                    </div>
                  }
                  deliveryHint={deliveryHint}
                />
                {/* Filled from the college when "deliver to my college" is
                    ticked; they price the college's own delivery rate. */}
                <input type="hidden" {...register("division")} />
                <input type="hidden" {...register("district")} />
                <input type="hidden" {...register("upazila")} />
              </>
            )}

            {/* Out of stock notice */}
            {outOfStock && (
              <div className={cn("flex items-start gap-3 rounded-2xl border border-coral/30 bg-coral/10 p-4", bn)}>
                <LuPackageX className="mt-0.5 shrink-0 text-lg text-coral" />
                <div>
                  <p className="font-semibold text-coral">{S.outOfStockTitle}</p>
                  <p className="mt-0.5 text-sm text-coral/90">{S.outOfStockText}</p>
                </div>
              </div>
            )}

            {/* Manual payment (bKash / Rocket / Nagad) — only when paying by hand */}
            {isManual && availableChannels.length > 0 && (
              <>
                <PaymentMethod
                  value={channel}
                  onChange={setChannel}
                  available={availableChannels}
                  disabled={processing}
                  bn={bn}
                  S={paymentSelLabels(S)}
                />
                <ManualPaymentDetails
                  channel={channel}
                  receivingNumber={receivingNumber}
                  instructions={settings?.instructions}
                  details={details}
                  onChange={patchDetails}
                  errors={manualErrors}
                  disabled={processing}
                  bn={bn}
                  S={manualLabels(S)}
                />
              </>
            )}

            {/* Manual payment not configured by admin yet */}
            {isManual && settings && availableChannels.length === 0 && (
              <div className={cn("flex items-start gap-3 rounded-2xl border border-coral/30 bg-coral/10 p-4", bn)}>
                <LuTriangleAlert className="mt-0.5 shrink-0 text-coral" />
                <p className="text-sm text-coral">
                  {availability.gateway
                    ? S.manualNotConfiguredUseGateway
                    : codAllowed
                      ? S.manualNotConfiguredUseCod
                      : S.manualNotConfigured}
                </p>
              </div>
            )}

            {/* Free course — no payment needed */}
            {isFreeCourse && (
              <div className={cn("flex items-start gap-3 rounded-2xl border border-accent/30 bg-accent-soft/50 p-4", bn)}>
                <LuShieldCheck className="mt-0.5 shrink-0 text-accent" />
                <p className="text-sm text-foreground">{S.freeCourseNote}</p>
              </div>
            )}
          </div>

          {/* Coupon, confirm, then the summary (sticky beside the form on a desktop) */}
          <div>
            <div className="space-y-3 lg:sticky lg:top-24">
              {/* Coupon — a link until it is wanted; once applied, a box that
                  keeps celebrating so a coupon brought from the landing page is
                  seen to be on. */}
              {isBook && needsPayment && (
                appliedCoupon ? (
                  <div className="relative overflow-hidden rounded-2xl border border-accent/40 bg-accent-soft/50 px-4 py-3">
                    <Celebration />
                    <div className="relative flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className={cn("flex items-center gap-1.5 font-bold text-foreground", bn)}>
                          <LuPartyPopper className="text-accent" /> {appliedCoupon.code}
                        </p>
                        {couponDiscount > 0 && (
                          <p className={cn("text-xs font-semibold text-accent", bn)}>
                            {S.couponApplied(formatTk(couponDiscount))}
                          </p>
                        )}
                        {couponDiscount <= 0 && appliedCoupon.freeDelivery && (
                          <p className={cn("text-xs font-semibold text-accent", bn)}>{S.couponFreeDelivery}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={removeCoupon}
                        disabled={processing}
                        className={cn("shrink-0 text-xs font-medium text-muted-foreground underline-offset-2 hover:text-coral hover:underline", bn)}
                      >
                        {S.couponRemove}
                      </button>
                    </div>
                  </div>
                ) : (
                  // The box sits right beside "কুপন আছে?" (23 Oct 2026, the
                  // shop: the space next to it was empty).
                  <div>
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 text-[16px] font-semibold text-blue-600 underline underline-offset-4 dark:text-blue-400 sm:text-[18px]",
                          bn
                        )}
                      >
                        <LuTicket /> {S.couponHeading}
                      </span>
                      <input
                        value={couponInput}
                        onChange={(e) => {
                          setCouponInput(e.target.value);
                          if (couponErr) setCouponErr("");
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void applyCoupon();
                          }
                        }}
                        placeholder={S.couponPlaceholder}
                        disabled={couponBusy || processing}
                        aria-label={S.couponHeading}
                        className="min-w-0 flex-1 rounded-xl border border-border bg-background px-3 py-2 text-sm uppercase tracking-wide outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/25"
                      />
                      <button
                        type="button"
                        onClick={() => void applyCoupon()}
                        disabled={couponBusy || processing || !couponInput.trim()}
                        className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0", bn)}
                      >
                        {couponBusy ? <LuLoaderCircle className="animate-spin" /> : S.couponApply}
                      </button>
                    </div>
                    {couponErr && <p className={cn("mt-1.5 text-xs text-coral", bn)}>{couponErr}</p>}
                  </div>
                )
              )}

              {!outOfStock && (
                <>
                  {submitError && (
                    <div
                      role="alert"
                      className={cn("flex items-start gap-2 rounded-xl border border-coral/30 bg-coral/10 px-4 py-3 text-sm text-coral", bn)}
                    >
                      <LuTriangleAlert className="mt-0.5 shrink-0" />
                      <span>{submitError}</span>
                    </div>
                  )}

                  {/* What is still missing, beside the button that was tapped. */}
                  {stillMissing.length > 0 && (
                    <div
                      role="alert"
                      className={cn("rounded-xl border border-coral/30 bg-coral/10 px-4 py-3 text-sm text-coral", bn)}
                    >
                      <p className="flex items-center gap-2 font-semibold">
                        <LuTriangleAlert className="shrink-0" /> {S.missingIntro}
                      </p>
                      <ul className="mt-1.5 list-disc space-y-0.5 pl-9">
                        {stillMissing.map((s) => (
                          <li key={s}>{S.missingStep[s]}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Consent, right above the button it gates (the payment
                      gateway's rules need it on the page). */}
                  <label
                    data-checkout-missing={consentMissing ? "true" : undefined}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 transition-colors",
                      agreed
                        ? "border-accent/40 bg-accent-soft"
                        : consentMissing
                          ? "border-coral bg-coral/5 ring-2 ring-coral/25"
                          : "border-border bg-muted/40 hover:border-primary/40"
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={agreed}
                      onChange={(e) => {
                        setAgreed(e.target.checked);
                        if (e.target.checked && submitError === S.consentRequired) setSubmitError("");
                      }}
                      disabled={processing}
                      // 20px: tapped with a thumb.
                      className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-accent"
                    />
                    <span className={cn("text-xs leading-relaxed text-muted-foreground", bn)}>
                      {S.consentPrefix}{" "}
                      {CONSENT_POLICIES.map((slug, i) => {
                        const page = LEGAL_PAGES.find((p) => p.slug === slug)!;
                        return (
                          <span key={slug}>
                            {i > 0 && (i === CONSENT_POLICIES.length - 1 ? ` ${S.consentAnd} ` : ", ")}
                            <Link
                              href={`/${page.slug}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              // Its own tab: reading the refund policy must not
                              // lose the order behind it.
                              onClick={(e) => e.stopPropagation()}
                              className="font-semibold text-primary underline underline-offset-2 hover:text-primary-hover"
                            >
                              {isBengali ? page.bn : page.en}
                            </Link>
                          </span>
                        );
                      })}
                      {S.consentSuffix}
                    </span>
                  </label>

                  {/* Delivery note — a link until it is wanted, next to the
                      button so it goes with this order. */}
                  {isPrinted && (
                    noteOpen ? (
                      <Input placeholder={S.shipNotePh} autoFocus {...register("note")} className="text-sm" />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setNoteOpen(true)}
                        className={cn("inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline", bn)}
                      >
                        <LuNotebookPen /> {S.noteAdd}
                      </button>
                    )
                  )}

                  <Button
                    size="lg"
                    variant="accent"
                    className={cn("w-full", bn)}
                    // Never disabled for a missing tick or field: the tap is
                    // what shows the buyer what is left (see onConfirm).
                    disabled={processing || (isManual && availableChannels.length === 0)}
                    onClick={() => void onConfirm()}
                  >
                    {processing ? (
                      <>
                        <LuLoaderCircle className="animate-spin text-lg" /> {stepLabel(step, S)}
                      </>
                    ) : isFreeCourse ? (
                      S.enrollFree
                    ) : isCod ? (
                      S.placeCodOrder
                    ) : isGateway ? (
                      S.payNow
                    ) : (
                      S.submitPay
                    )}
                  </Button>

                  {(isCod || isGateway) && (
                    <p className={cn("text-center text-xs text-muted-foreground", bn)}>
                      {isCod ? S.codConfirmNote : S.gatewaySecureNote}
                    </p>
                  )}
                </>
              )}

              {outOfStock && (
                <Link
                  href="/books"
                  className={cn(buttonVariants({ variant: "outline", size: "lg" }), "w-full", bn)}
                >
                  {S.browseBooks} <LuChevronRight />
                </Link>
              )}

              <OrderSummary
                type={type as CheckoutType}
                course={course}
                book={book}
                quantity={quantity}
                bn={bn}
                S={summaryLabels(S)}
                showDelivery={Boolean(isPrinted && !outOfStock)}
                deliveryCharge={deliveryCharge}
                deliveryWaivedFrom={deliveryCharge === 0 ? deliveryBeforeCoupon : 0}
                freeDeliveryLabel={
                  isPrinted && freeShip.applies
                    ? freeShip.label || S.freeShipDefault
                    : // Only a nudge the buyer can act on: online payment has to be on offer.
                      isPrinted && freeShip.enabled && freeShip.onlineOnly && availability.gateway
                      ? S.freeShipIfOnline
                      : undefined
                }
                isCod={isCod}
                unit={bp?.list}
                discountLines={discountLines}
                isPreOrder={isPreOrder}
              />
            </div>
          </div>
        </div>
      </Container>
    </main>
  );
}

// ── Quantity stepper ─────────────────────────────────────────────────────────
function QuantityStepper({
  value,
  min,
  max,
  onChange,
  disabled,
  label,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  disabled?: boolean;
  label: string;
}) {
  const dec = () => onChange(Math.max(min, value - 1));
  const inc = () => onChange(Math.min(max, value + 1));
  return (
    <div className="flex items-center gap-1 rounded-xl border border-border bg-background p-1" aria-label={label}>
      <button
        type="button"
        onClick={dec}
        disabled={disabled || value <= min}
        className="flex h-9 w-9 items-center justify-center rounded-lg text-foreground transition-colors hover:bg-muted disabled:opacity-40 disabled:pointer-events-none"
        aria-label="decrease"
      >
        <LuMinus />
      </button>
      <span className="w-9 text-center font-semibold text-foreground tabular-nums">{value}</span>
      <button
        type="button"
        onClick={inc}
        disabled={disabled || value >= max}
        className="flex h-9 w-9 items-center justify-center rounded-lg text-foreground transition-colors hover:bg-muted disabled:opacity-40 disabled:pointer-events-none"
        aria-label="increase"
      >
        <LuPlus />
      </button>
    </div>
  );
}

// ── Loading skeleton ─────────────────────────────────────────────────────────
function CheckoutSkeleton({ bn, S }: { bn: string; S: Copy }) {
  return (
    <main className="py-8 sm:py-12">
      <Container>
        <div className="mb-6 h-8 w-48 animate-pulse rounded bg-muted" />
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)] lg:gap-8">
          <div className="space-y-6">
            <div className="h-40 w-full animate-pulse rounded-2xl bg-muted" />
            <div className="h-28 w-full animate-pulse rounded-2xl bg-muted" />
          </div>
          <div className="space-y-4">
            <div className="h-56 w-full animate-pulse rounded-2xl bg-muted" />
            <div className="h-12 w-full animate-pulse rounded-xl bg-muted" />
          </div>
        </div>
        <span className="sr-only">{S.loading}</span>
      </Container>
    </main>
  );
}

// ── Step → button label ──────────────────────────────────────────────────────
function stepLabel(step: CheckoutStep, S: Copy): string {
  switch (step) {
    case "creating":
      return S.stepCreating;
    case "initiating":
      return S.stepInitiating;
    case "paying":
      return S.stepPaying;
    case "redirecting":
      return S.stepRedirecting;
    case "confirming":
      return S.stepConfirming;
    default:
      return S.stepProcessing;
  }
}

// ── Copy (bilingual, local — no locale JSON edits) ───────────────────────────
type Copy = typeof EN;

const EN = {
  loading: "Loading checkout…",
  eyebrow: "Secure checkout",
  title: "Order this book",
  titleCourse: "Enroll in the course",
  back: "Back",
  confirmPay: "Confirm & Pay",
  submitPay: "Submit Payment",
  placeCodOrder: "Place Order",
  enrollFree: "Enroll for Free",
  secureNote: "Your enrollment is processed securely.",
  verifyNote: "Your payment will be verified by our team, usually within 24 hours.",
  codConfirmNote: "No payment now — pay the courier when your book arrives.",

  // Consent. The buyer must agree before an order is placed — a payment
  // gateway's review asks to see this, and it is where the refund window and
  // the delivery timeline are actually agreed to.
  consentPrefix: "I have read and agree to the",
  consentAnd: "and",
  consentSuffix: ".",
  consentRequired: "Please accept the terms and policies before continuing.",
  missingIntro: "Before you confirm the order:",
  missingStep: {
    address: "Fill in the fields marked in red above",
    college: "Choose your medical college",
    session: "Choose your session (1st or 2nd year)",
    payment: "Add your payment details",
    consent: "Tick the box below to accept the terms",
  } as Record<MissingStep, string>,

  // Pay-now vs cash-on-delivery
  payModeHeading: "How would you like to pay?",
  payModeSubtitle: "Choose one — you can pay now, or when the book reaches you.",
  codTitle: "Cash on Delivery",
  codText: "Pay the courier in cash when your book arrives.",
  onlineTitle: "Pay now (bKash / Rocket / Nagad)",
  onlineText: "Send Money to our number and enter the transaction ID.",
  codUnavailable: "Cash on delivery is unavailable right now.",
  codDigitalOnly: "Cash on delivery is only for printed books.",
  codHowTitle: "How cash on delivery works",
  codStep1: "Place the order — nothing is charged now.",
  codStep2: "We pack the order and hand it to the courier.",
  codStep3: "Pay the courier in cash when the book reaches you.",
  manualNotConfiguredUseCod:
    "Online payment is not set up yet — please choose Cash on Delivery.",
  manualNotConfiguredUseGateway:
    "Send Money is not set up yet — please use Pay Instantly instead.",

  // Hosted gateway (bKash / SSLCommerz)
  payNow: "Pay Now",
  onlineOffPct: (v: number) => `${v}% off`,
  onlineOffTk: (v: number) => `৳${v} off`,
  freeShipDefault: "Free delivery",
  freeShipIfOnline: "Pay online for free delivery",
  gatewayTitle: "Pay now",
  gatewayText: "Pay with bKash or card on a secure page. Your order confirms at once.",
  gatewayBadge: "Instant",
  gatewaySecureNote: "You'll finish the payment on the provider's own secure page.",
  gatewayHowTitle: "How paying instantly works",
  gatewayStep1: "We take you to the payment provider's secure page.",
  gatewayStep2: "Complete the payment there with your wallet PIN or card.",
  gatewayStep3: "You come straight back and your order is confirmed — no waiting for verification.",
  gatewayPickHeading: "Choose a payment provider",
  gatewayPickSubtitle: "Both are secure. Pick whichever you prefer.",
  gatewayBkash: "bKash",
  gatewayBkashText: "Pay directly from your bKash wallet.",
  gatewaySsl: "Cards & other wallets",
  gatewaySslText: "Card, Nagad, Rocket and internet banking via SSLCommerz.",
  gatewaySandboxNote: "Test mode — no real money will be charged.",

  // Payment return screen (back from the gateway)
  retLoading: "Confirming your payment…",
  retSuccessTitle: "Payment successful!",
  retSuccessSub: "Your payment went through and your order is confirmed.",
  retFailTitle: "Payment did not go through",
  retFailSub:
    "No money has been taken. You can try again, or place the order with Cash on Delivery instead.",
  retCancelTitle: "Payment cancelled",
  retCancelSub: "You cancelled the payment, so nothing was charged. Your order is still waiting.",
  retRefLabel: "Order number",
  retTryAgain: "Try again",
  retViewOrder: "View my order",
  retBackToBooks: "Back to books",

  // Delivery
  areaLabel: "Delivery area",
  insideDhaka: "Inside Dhaka",
  outsideDhaka: "Outside Dhaka",
  deliveryCharge: "Delivery charge",
  freeDelivery: "Free",

  // Cash-on-delivery confirmation screen
  // No promise of a phone call anywhere on this screen. The shop stopped
  // making it (20 Sep 2026): the order is confirmed on the spot, the buyer's
  // SMS says exactly that, and a promised call that does not come is what the
  // "where is my book" messages were.
  codSuccessTitle: "Order confirmed!",
  codSuccessSub: "Your order is confirmed. The book reaches your address within two to three days.",
  // A pre-order has no two or three days to promise — the print run is not in
  // yet. The release date is on the pre-order note just below this line.
  codSuccessSubPreOrder: "Your pre-order is confirmed. The book is sent as soon as the print run arrives.",
  codCollectLabel: "Pay on delivery",
  codNextTitle: "What happens next",
  codNext1: "Your order is confirmed and is being packed.",
  codNext2: "The book is handed to the courier and sent to you.",
  codNext3: "Pay the courier in cash and receive your book.",
  codSupport: "Any problem? Call",
  stepProcessing: "Processing…",
  stepCreating: "Placing order…",
  stepInitiating: "Submitting…",
  stepPaying: "Submitting…",
  stepRedirecting: "Opening secure payment…",
  stepConfirming: "Submitting details…",
  genericErr: "Something went wrong. Please try again.",
  network: "Could not reach the server. Check your connection.",
  // not found
  notFoundTitle: "We couldn't load this item",
  notFoundText:
    "The checkout link is invalid or the course/book is no longer available. Please pick an item to continue.",
  browseCourses: "Browse courses",
  browseBooks: "Browse books",
  // quantity / stock
  qtyHeading: "Books",
  inStock: (n: number) => `${n} in stock`,
  outOfStockTitle: "Out of stock",
  outOfStockText: "This printed book is currently unavailable. Please check back later.",
  // pre-order
  preOrderBadge: (disc: string) => `Pre-order · ${disc} off`,
  preOrderFallback: "This book is not printed yet. Order now at the pre-order price.",
  preOrderShipOn: (d: string) => `Delivery starts ${d}`,
  preOrderQtyNote: "Not printed yet — reserved for you",
  preOrderShipTitle: "About your pre-order",
  preOrderShipGeneric: "This is a pre-order — we'll ship it as soon as it's printed.",
  sumPreOrderSaved: "Pre-order discount",
  // order summary
  sumHeading: "Order summary",
  sumCourse: "Course",
  sumBook: "Book",
  sumPrinted: "Printed",
  sumDigital: "Digital",
  sumBy: "by",
  sumUnitPrice: "Price",
  sumQuantity: "Books",
  sumSubtotal: "Subtotal",
  sumTotal: "Total",
  sumPayable: "Payable",
  sumFree: "Free",
  sumSave: "You save",
  sumPreOrder: "Pre-order",
  sumPreOrderDiscount: (pct: number) => `Pre-order discount (${pct}%)`,
  // Default names for the three offers when the admin left a label blank.
  sumOfferNames: { preorder: "Pre-order offer", normal: "Discount", online: "Online payment discount" },
  // Coupon
  couponHeading: "Have a coupon?",
  couponFreeDelivery: "Free delivery with this coupon",
  noteAdd: "Add a delivery note",
  couponPlaceholder: "Coupon code",
  couponApply: "Apply",
  couponRemove: "Remove",
  couponApplied: (amt: string) => `Coupon applied — you save ${amt}`,
  couponInvalid: "This coupon could not be applied.",
  couponLine: (code: string) => `Coupon (${code})`,
  sumDuration: (m: number) => `${m} ${m === 1 ? "month" : "months"} programme`,
  // shipping
  shipHeading: "Shipping address",
  shipSubtitle: "Where should we deliver your printed book?",
  shipName: "Full name",
  shipNamePh: "e.g. Dr. Ayesha Rahman",
  shipPhone: "Mobile number",
  shipPhonePh: "01XXXXXXXXX",
  shipAltPhone: "Another mobile number",
  shipAltPhonePh: "01XXXXXXXXX",
  shipEmail: "Email",
  shipEmailPh: "you@example.com",
  shipCollege: "Medical college",
  shipCollegePh: "Choose your medical college",
  shipToCollege: "Deliver to my medical college's address",
  shipToCollegeHint: "Tick it and the address below follows your college. Leave it and write your own address.",
  shipErrAltPhone: "The second number is not a valid mobile number",
  shipErrEmail: "Enter a valid email address",
  shipErrCollege: "Choose your medical college",
  collegeRateApplied: (college: string, tk: number) =>
    tk === 0
      ? `Delivery is free to ${college}'s area.`
      : `${college}'s own delivery rate applies: ${formatTk(tk)}.`,
  collegeRateAvailable: (upazila: string, district: string, tk: number) =>
    `Sent to ${upazila}, ${district}, this order gets the college's own delivery rate — ${
      tk === 0 ? "free" : formatTk(tk)
    }.`,
  shipAddress: "Address",
  shipAddressPh: "Hall/house, road, area, district",
  shipDivision: "Division",
  shipDistrict: "District",
  shipUpazila: "Upazila / Thana",
  shipSelectPh: "Select",
  shipSelectDistrictFirst: "Pick a division first",
  shipSelectUpazilaFirst: "Pick a district first",
  shipPrefilled: "District and division were filled in from your profile. Shipping somewhere else? Change them.",
  shipPrefilledFrom: (college: string) =>
    `The address was filled in from ${college}. Sending the book somewhere else? Change it.`,
  shipPrefillClear: "Different address",
  zoneFollowsDistrict: (district: string, zone: string) =>
    `Delivery is charged by district — ${district} counts as ${zone}.`,
  shipNote: "Delivery note",
  shipNotePh: "Landmark or instructions",
  shipOptional: "optional",
  shipErrName: "Name is required",
  shipErrPhone: "Enter a valid mobile number, e.g. 01712345678",
  shipErrAddress: "Address is required",
  shipErrDivision: "Select a division",
  shipErrDistrict: "Select a district",
  shipErrUpazila: "Select an upazila / thana",
  // payment — manual (bKash / Rocket / Nagad)
  payHeading: "Payment method",
  paySubtitle: "Choose the wallet you'll send money from.",
  manualHeading: "Payment details",
  manualSubtitle: "After sending the money, fill in the details below so we can verify it.",
  manualSendTo: (c: string) => `Send Money to this ${c} number`,
  manualCopy: "Copy",
  manualCopied: "Copied",
  manualTxn: "Transaction ID (TrxID)",
  manualTxnPh: "e.g. 9F3AB7C2D1",
  manualSender: "Sender number",
  manualSenderPh: "The number you sent from",
  manualSentAt: "Date & time sent",
  manualNote: "Note",
  manualNotePh: "Anything we should know",
  manualErrTxn: "Transaction ID is required",
  manualErrSender: "Sender number is required",
  manualErrSentAt: "Please select when you sent the payment",
  manualNotConfigured: "Online payment is being set up. Please contact us to complete your purchase.",
  freeCourseNote: "This course is free — click below to enroll instantly.",
  chBkash: "bKash",
  chRocket: "Rocket",
  chNagad: "Nagad",
  // manual pending success
  pendingTitle: "Payment submitted!",
  pendingCourseSub:
    "Your payment is now awaiting verification. You'll get course access once an admin approves it (usually within 24 hours).",
  pendingBookDigitalSub:
    "Your order is placed. Your download unlocks once your payment is verified (usually within 24 hours).",
  pendingBookPrintedSub:
    "Your order is placed. We'll prepare it for delivery once your payment is verified (usually within 24 hours).",
  pendingRefLabel: "Reference",
  pendingChannelLabel: "Paid via",
  pendingStatusLabel: "Status",
  pendingStatusValue: "Awaiting verification",
  viewMyOrders: "View my orders",
  trackByPhone: "Track this order",
  guestTrackNote: (phone: string) =>
    phone
      ? `No account needed — look this order up any time with ${phone} in "Track your order" on the home page.`
      : `No account needed — look this order up any time with your mobile number in "Track your order" on the home page.`,
  // success
  successTitle: "Payment successful!",
  successCourseSub: "Your enrollment is confirmed. You now have access to the course.",
  successBookDigitalSub: "Your order is complete. Download your digital book below.",
  successBookPrintedSub: "Your order is confirmed and is being prepared for delivery.",
  successRef: "Reference",
  successOrder: "Order number",
  successPaid: "Amount paid",
  successMethod: "Method",
  successStatus: "Status",
  successDownload: "Download book",
  successDownloading: "Preparing download…",
  successDownloadReady: "Your secure file opens in a new tab.",
  successGoToCourses: "Go to My Courses",
  successShippingNote:
    "We'll ship your book to the address provided and update the status as it progresses.",
  successContinueCourses: "Browse more courses",
  successContinueBooks: "Continue shopping",
  successDownloadErr: "Could not get the download link. Please try again.",
  // status names
  status_processing: "Processing",
  status_access_granted: "Access granted",
  status_shipped: "Shipped",
  status_delivered: "Delivered",
  status_pending: "Pending",
  status_paid: "Paid",
};

const BN: Copy = {
  loading: "চেকআউট লোড হচ্ছে…",
  eyebrow: "নিরাপদ চেকআউট",
  title: "বইটি অর্ডার করুন",
  titleCourse: "কোর্সে ভর্তি হন",
  back: "ফিরে যান",
  confirmPay: "নিশ্চিত করুন ও পেমেন্ট দিন",
  submitPay: "পেমেন্ট সাবমিট করুন",
  placeCodOrder: "অর্ডার কনফার্ম করুন",
  enrollFree: "ফ্রিতে এনরোল করুন",
  secureNote: "আপনার এনরোলমেন্ট নিরাপদভাবে প্রক্রিয়া করা হয়।",
  verifyNote: "আপনার পেমেন্ট আমাদের টিম যাচাই করবে, সাধারণত ২৪ ঘণ্টার মধ্যে।",
  codConfirmNote: "এখন কোনো টাকা লাগবে না — বই হাতে পেয়ে কুরিয়ারকে দেবেন।",

  // সম্মতি
  consentPrefix: "আমি",
  consentAnd: "ও",
  consentSuffix: " পড়েছি এবং মেনে নিচ্ছি।",
  consentRequired: "এগিয়ে যাওয়ার আগে শর্তাবলি ও পলিসিগুলো মেনে নিন।",
  missingIntro: "অর্ডার কনফার্ম করার আগে:",
  missingStep: {
    address: "উপরে লাল দাগ দেওয়া ঘরগুলো পূরণ করুন",
    college: "আপনার মেডিকেল কলেজ বেছে নিন",
    session: "আপনার Session বেছে নিন (1st বা 2nd year)",
    payment: "পেমেন্টের তথ্য দিন",
    consent: "নিচের ঘরে টিক দিয়ে শর্তাবলি মেনে নিন",
  },

  // Pay-now vs cash-on-delivery
  payModeHeading: "টাকা কীভাবে দিতে চান?",
  payModeSubtitle: "একটি বেছে নিন — এখনই দিতে পারেন, অথবা বই হাতে পেয়ে দিতে পারেন।",
  codTitle: "ক্যাশ অন ডেলিভারি",
  codText: "বই হাতে পাওয়ার সময় কুরিয়ারকে নগদ টাকা দেবেন।",
  onlineTitle: "এখনই পেমেন্ট (বিকাশ / রকেট / নগদ)",
  onlineText: "আমাদের নম্বরে Send Money করে ট্রানজেকশন আইডি দিন।",
  codUnavailable: "ক্যাশ অন ডেলিভারি এখন বন্ধ আছে।",
  codDigitalOnly: "ক্যাশ অন ডেলিভারি শুধু ছাপা বইয়ের জন্য।",
  codHowTitle: "ক্যাশ অন ডেলিভারি যেভাবে কাজ করে",
  codStep1: "অর্ডার দিন — এখন কোনো টাকা কাটা হবে না।",
  codStep2: "আমরা অর্ডারটি প্যাক করে কুরিয়ারে পাঠিয়ে দেব।",
  codStep3: "বই হাতে পাওয়ার সময় কুরিয়ারকে নগদ টাকা দেবেন।",
  manualNotConfiguredUseCod:
    "অনলাইন পেমেন্ট এখনো চালু হয়নি — ক্যাশ অন ডেলিভারি বেছে নিন।",
  manualNotConfiguredUseGateway:
    "Send Money এখনো চালু হয়নি — এখনই পেমেন্ট অপশনটি ব্যবহার করুন।",

  // Hosted gateway (bKash / SSLCommerz)
  payNow: "এখনই পেমেন্ট করুন",
  onlineOffPct: (v: number) => `${v}% ছাড়ে`,
  freeShipDefault: "ফ্রি ডেলিভারি",
  freeShipIfOnline: "অনলাইনে পেমেন্ট করলে ফ্রি ডেলিভারি",
  onlineOffTk: (v: number) => `৳${v} ছাড়ে`,
  gatewayTitle: "এখনই পেমেন্ট",
  gatewayText: "বিকাশ বা কার্ড দিয়ে নিরাপদ পেজে পেমেন্ট করুন। অর্ডার সাথে সাথেই কনফার্ম হবে।",
  gatewayBadge: "ইনস্ট্যান্ট",
  gatewaySecureNote: "পেমেন্টটি প্রোভাইডারের নিজস্ব নিরাপদ পেজে সম্পন্ন হবে।",
  gatewayHowTitle: "সাথে সাথে পেমেন্ট যেভাবে কাজ করে",
  gatewayStep1: "আমরা আপনাকে পেমেন্ট প্রোভাইডারের নিরাপদ পেজে নিয়ে যাব।",
  gatewayStep2: "সেখানে ওয়ালেট পিন বা কার্ড দিয়ে পেমেন্ট সম্পন্ন করুন।",
  gatewayStep3: "সাথে সাথেই ফিরে আসবেন এবং অর্ডার কনফার্ম হয়ে যাবে — যাচাইয়ের অপেক্ষা নেই।",
  gatewayPickHeading: "পেমেন্ট প্রোভাইডার বেছে নিন",
  gatewayPickSubtitle: "দুটোই নিরাপদ। যেটি পছন্দ সেটি বেছে নিন।",
  gatewayBkash: "বিকাশ",
  gatewayBkashText: "সরাসরি আপনার বিকাশ ওয়ালেট থেকে পেমেন্ট করুন।",
  gatewaySsl: "কার্ড ও অন্যান্য ওয়ালেট",
  gatewaySslText: "SSLCommerz-এর মাধ্যমে কার্ড, নগদ, রকেট ও ইন্টারনেট ব্যাংকিং।",
  gatewaySandboxNote: "টেস্ট মোড — আসল কোনো টাকা কাটা হবে না।",

  // Payment return screen (back from the gateway)
  retLoading: "আপনার পেমেন্ট নিশ্চিত করা হচ্ছে…",
  retSuccessTitle: "পেমেন্ট সফল হয়েছে!",
  retSuccessSub: "আপনার পেমেন্ট সম্পন্ন হয়েছে এবং অর্ডার কনফার্ম হয়েছে।",
  retFailTitle: "পেমেন্ট সম্পন্ন হয়নি",
  retFailSub:
    "কোনো টাকা কাটা হয়নি। আবার চেষ্টা করতে পারেন, অথবা ক্যাশ অন ডেলিভারিতে অর্ডার করতে পারেন।",
  retCancelTitle: "পেমেন্ট বাতিল হয়েছে",
  retCancelSub: "আপনি পেমেন্ট বাতিল করেছেন, তাই কোনো টাকা কাটা হয়নি। অর্ডারটি এখনো অপেক্ষায় আছে।",
  retRefLabel: "অর্ডার নম্বর",
  retTryAgain: "আবার চেষ্টা করুন",
  retViewOrder: "আমার অর্ডার দেখুন",
  retBackToBooks: "বই দেখুন",

  // Delivery
  areaLabel: "ডেলিভারি এলাকা",
  insideDhaka: "ঢাকার ভেতরে",
  outsideDhaka: "ঢাকার বাইরে",
  deliveryCharge: "ডেলিভারি চার্জ",
  freeDelivery: "ফ্রি",

  // Cash-on-delivery confirmation screen
  codSuccessTitle: "অর্ডার কনফার্ম হয়েছে!",
  codSuccessSub: "আপনার অর্ডার কনফার্ম হয়েছে। দুই থেকে তিন দিনের ভিতরে বইটি আপনার ঠিকানায় পৌঁছে যাবে।",
  codSuccessSubPreOrder: "আপনার প্রি-অর্ডার কনফার্ম হয়েছে। বই ছাপা হয়ে এলেই আপনার ঠিকানায় পাঠিয়ে দেওয়া হবে।",
  codCollectLabel: "ডেলিভারির সময় দিতে হবে",
  codNextTitle: "এরপর যা হবে",
  codNext1: "আপনার অর্ডার কনফার্ম হয়েছে, প্যাক করা হচ্ছে।",
  codNext2: "বইটি কুরিয়ারে দিয়ে আপনার ঠিকানায় পাঠানো হবে।",
  codNext3: "বই হাতে পেয়ে কুরিয়ারকে নগদ টাকা দেবেন।",
  codSupport: "কোনো সমস্যা হলে কল করুন",
  stepProcessing: "প্রসেস হচ্ছে…",
  stepCreating: "অর্ডার তৈরি হচ্ছে…",
  stepInitiating: "সাবমিট হচ্ছে…",
  stepPaying: "সাবমিট হচ্ছে…",
  stepRedirecting: "নিরাপদ পেমেন্ট পেজ খোলা হচ্ছে…",
  stepConfirming: "তথ্য সাবমিট হচ্ছে…",
  genericErr: "কিছু একটা সমস্যা হয়েছে। আবার চেষ্টা করুন।",
  network: "সার্ভারে সংযোগ করা যায়নি। ইন্টারনেট চেক করুন।",
  notFoundTitle: "এই আইটেমটি লোড করা যায়নি",
  notFoundText:
    "চেকআউট লিংকটি সঠিক নয় অথবা কোর্স/বইটি আর নেই। এগিয়ে যেতে একটি আইটেম নির্বাচন করুন।",
  browseCourses: "কোর্স দেখুন",
  browseBooks: "বই দেখুন",
  qtyHeading: "বই সংখ্যা",
  inStock: (n: number) => `স্টকে ${n} টি আছে`,
  outOfStockTitle: "স্টকে নেই",
  outOfStockText: "এই প্রিন্টেড বইটি এই মুহূর্তে অনুপলব্ধ। পরে আবার দেখুন।",
  preOrderBadge: (disc: string) => `প্রি-অর্ডার · ${disc} ছাড়`,
  preOrderFallback: "বইটি এখনো ছাপা হয়নি। প্রি-অর্ডার দামে এখনই অর্ডার করুন।",
  preOrderShipOn: (d: string) => `${d} থেকে ডেলিভারি শুরু`,
  preOrderQtyNote: "এখনো ছাপা হয়নি — আপনার জন্য রাখা থাকবে",
  preOrderShipTitle: "আপনার প্রি-অর্ডার সম্পর্কে",
  preOrderShipGeneric: "এটি একটি প্রি-অর্ডার — ছাপা হওয়ার সাথে সাথেই পাঠিয়ে দেওয়া হবে।",
  sumPreOrderSaved: "প্রি-অর্ডার ছাড়",
  sumHeading: "অর্ডার সারাংশ",
  sumCourse: "কোর্স",
  sumBook: "বই",
  sumPrinted: "প্রিন্টেড",
  sumDigital: "ডিজিটাল",
  sumBy: "লেখক:",
  sumUnitPrice: "বইয়ের মূল্য",
  sumQuantity: "বই সংখ্যা",
  sumSubtotal: "সাবটোটাল",
  sumTotal: "মোট",
  sumPayable: "মোট দিতে হবে",
  sumFree: "ফ্রি",
  sumSave: "সাশ্রয়",
  sumPreOrder: "প্রি-অর্ডার",
  sumPreOrderDiscount: (pct: number) => `প্রি-অর্ডার ছাড় (${pct}%)`,
  sumOfferNames: { preorder: "প্রি-অর্ডার অফার", normal: "ছাড়", online: "অনলাইন পেমেন্টে ছাড়" },
  // Coupon
  couponHeading: "কুপন আছে?",
  couponFreeDelivery: "এই কুপনে ডেলিভারি ফ্রি",
  noteAdd: "ডেলিভারি নোট যোগ করুন",
  couponPlaceholder: "কুপন কোড",
  couponApply: "প্রয়োগ",
  couponRemove: "সরান",
  couponApplied: (amt: string) => `কুপন প্রয়োগ হয়েছে — সাশ্রয় ${amt}`,
  couponInvalid: "এই কুপনটি প্রয়োগ করা গেল না।",
  couponLine: (code: string) => `কুপন (${code})`,
  sumDuration: (m: number) => `${m} মাসের প্রোগ্রাম`,
  shipHeading: "ডেলিভারি ঠিকানা",
  shipSubtitle: "আপনার প্রিন্টেড বই কোথায় পৌঁছে দেব?",
  shipName: "পুরো নাম",
  shipNamePh: "যেমন: ডা. আয়েশা রহমান",
  shipPhone: "মোবাইল নম্বর",
  shipPhonePh: "01XXXXXXXXX",
  shipAltPhone: "আরেকটা মোবাইল নম্বর",
  shipAltPhonePh: "01XXXXXXXXX",
  shipEmail: "ইমেইল",
  shipEmailPh: "you@example.com",
  shipCollege: "মেডিকেল কলেজ",
  shipCollegePh: "আপনার মেডিকেল কলেজ বেছে নিন",
  shipToCollege: "মেডিকেল কলেজের ঠিকানায় ডেলিভারি নিন",
  shipToCollegeHint: "টিক দিলে নিচের ঠিকানা কলেজ অনুযায়ী বসে যাবে। না দিলে নিজের ঠিকানা লিখুন।",
  shipErrAltPhone: "দ্বিতীয় নম্বরটি সঠিক মোবাইল নম্বর নয়",
  shipErrEmail: "সঠিক ইমেইল দিন",
  shipErrCollege: "মেডিকেল কলেজ বেছে নিন",
  collegeRateApplied: (college: string, tk: number) =>
    tk === 0
      ? `${college}-এর এলাকায় ডেলিভারি ফ্রি।`
      : `${college}-এর বিশেষ ডেলিভারি চার্জ প্রযোজ্য: ${formatTk(tk)}।`,
  collegeRateAvailable: (upazila: string, district: string, tk: number) =>
    `${district} জেলার ${upazila}-তে পাঠালে এই কলেজের বিশেষ ডেলিভারি চার্জ পাবেন — ${
      tk === 0 ? "ফ্রি" : formatTk(tk)
    }।`,
  shipAddress: "ঠিকানা",
  shipAddressPh: "হল/বাসা, রোড, এলাকা, জেলা",
  shipDivision: "বিভাগ",
  shipDistrict: "জেলা",
  shipUpazila: "উপজেলা / থানা",
  shipSelectPh: "নির্বাচন করুন",
  shipSelectDistrictFirst: "আগে বিভাগ বেছে নিন",
  shipSelectUpazilaFirst: "আগে জেলা বেছে নিন",
  shipPrefilled:
    "জেলা ও বিভাগ আপনার প্রোফাইল থেকে বসানো হয়েছে। অন্য ঠিকানায় পাঠাতে চাইলে বদলে নিন।",
  shipPrefilledFrom: (college: string) =>
    `ঠিকানা ${college} অনুযায়ী বসানো হয়েছে। অন্য ঠিকানায় পাঠাতে চাইলে বদলে নিন।`,
  shipPrefillClear: "অন্য ঠিকানা",
  zoneFollowsDistrict: (district: string, zone: string) =>
    `ডেলিভারি চার্জ জেলা অনুযায়ী হিসাব হয় — ${district} মানে ${zone}।`,
  shipNote: "ডেলিভারি নোট",
  shipNotePh: "ল্যান্ডমার্ক বা নির্দেশনা",
  shipOptional: "ঐচ্ছিক",
  shipErrName: "নাম দিন",
  shipErrPhone: "সঠিক মোবাইল নম্বর দিন, যেমন 01712345678",
  shipErrAddress: "ঠিকানা দিন",
  shipErrDivision: "বিভাগ বেছে নিন",
  shipErrDistrict: "জেলা বেছে নিন",
  shipErrUpazila: "উপজেলা / থানা বেছে নিন",
  payHeading: "পেমেন্ট পদ্ধতি",
  paySubtitle: "যে ওয়ালেট থেকে টাকা পাঠাবেন সেটি বেছে নিন।",
  manualHeading: "পেমেন্টের তথ্য",
  manualSubtitle: "টাকা পাঠানোর পর নিচের তথ্যগুলো দিন, যাতে আমরা যাচাই করতে পারি।",
  manualSendTo: (c: string) => `এই ${c} নাম্বারে Send Money করুন`,
  manualCopy: "কপি",
  manualCopied: "কপি হয়েছে",
  manualTxn: "ট্রানজেকশন আইডি (TrxID)",
  manualTxnPh: "যেমন: 9F3AB7C2D1",
  manualSender: "যে নাম্বার থেকে পাঠিয়েছেন",
  manualSenderPh: "যে নাম্বার থেকে পাঠিয়েছেন",
  manualSentAt: "কখন পাঠিয়েছেন (তারিখ ও সময়)",
  manualNote: "নোট",
  manualNotePh: "অতিরিক্ত কিছু জানানোর থাকলে",
  manualErrTxn: "ট্রানজেকশন আইডি দিন",
  manualErrSender: "সেন্ডার নাম্বার দিন",
  manualErrSentAt: "কখন পাঠিয়েছেন তা নির্বাচন করুন",
  manualNotConfigured: "অনলাইন পেমেন্ট সেটআপ করা হচ্ছে। অর্ডার সম্পন্ন করতে আমাদের সাথে যোগাযোগ করুন।",
  freeCourseNote: "এই কোর্সটি ফ্রি — নিচে ক্লিক করে সাথে সাথে এনরোল করুন।",
  chBkash: "বিকাশ",
  chRocket: "রকেট",
  chNagad: "নগদ",
  pendingTitle: "পেমেন্ট সাবমিট হয়েছে!",
  pendingCourseSub:
    "আপনার পেমেন্ট এখন যাচাইয়ের অপেক্ষায়। অ্যাডমিন অনুমোদন করলে (সাধারণত ২৪ ঘণ্টার মধ্যে) কোর্স অ্যাক্সেস পাবেন।",
  pendingBookDigitalSub:
    "আপনার অর্ডার নেওয়া হয়েছে। পেমেন্ট যাচাই হলে (সাধারণত ২৪ ঘণ্টার মধ্যে) ডাউনলোড আনলক হবে।",
  pendingBookPrintedSub:
    "আপনার অর্ডার নেওয়া হয়েছে। পেমেন্ট যাচাই হলে (সাধারণত ২৪ ঘণ্টার মধ্যে) ডেলিভারির জন্য প্রস্তুত করা হবে।",
  pendingRefLabel: "রেফারেন্স",
  pendingChannelLabel: "পেমেন্ট মাধ্যম",
  pendingStatusLabel: "স্ট্যাটাস",
  pendingStatusValue: "যাচাইয়ের অপেক্ষায়",
  viewMyOrders: "আমার অর্ডার দেখুন",
  trackByPhone: "অর্ডার ট্র্যাক করুন",
  guestTrackNote: (phone: string) =>
    phone
      ? `অ্যাকাউন্ট লাগবে না — হোমপেজের "অর্ডার ট্র্যাক করুন"-এ ${phone} নম্বর দিলেই যেকোনো সময় এই অর্ডারের খবর দেখতে পাবেন।`
      : `অ্যাকাউন্ট লাগবে না — হোমপেজের "অর্ডার ট্র্যাক করুন"-এ আপনার মোবাইল নম্বর দিলেই যেকোনো সময় এই অর্ডারের খবর দেখতে পাবেন।`,
  successTitle: "পেমেন্ট সফল হয়েছে!",
  successCourseSub: "আপনার এনরোলমেন্ট নিশ্চিত হয়েছে। এখন আপনি কোর্সটি অ্যাক্সেস করতে পারবেন।",
  successBookDigitalSub: "আপনার অর্ডার সম্পন্ন হয়েছে। নিচে থেকে ডিজিটাল বই ডাউনলোড করুন।",
  successBookPrintedSub: "আপনার অর্ডার নিশ্চিত হয়েছে এবং ডেলিভারির জন্য প্রস্তুত করা হচ্ছে।",
  successRef: "রেফারেন্স",
  successOrder: "অর্ডার নম্বর",
  successPaid: "পরিশোধিত পরিমাণ",
  successMethod: "পদ্ধতি",
  successStatus: "স্ট্যাটাস",
  successDownload: "বই ডাউনলোড করুন",
  successDownloading: "ডাউনলোড প্রস্তুত হচ্ছে…",
  successDownloadReady: "আপনার নিরাপদ ফাইলটি নতুন ট্যাবে খুলবে।",
  successGoToCourses: "আমার কোর্সে যান",
  successShippingNote:
    "আমরা প্রদত্ত ঠিকানায় আপনার বই পাঠাব এবং অগ্রগতি অনুযায়ী স্ট্যাটাস আপডেট করব।",
  successContinueCourses: "আরও কোর্স দেখুন",
  successContinueBooks: "কেনাকাটা চালিয়ে যান",
  successDownloadErr: "ডাউনলোড লিংক পাওয়া যায়নি। আবার চেষ্টা করুন।",
  status_processing: "প্রক্রিয়াধীন",
  status_access_granted: "অ্যাক্সেস দেওয়া হয়েছে",
  status_shipped: "পাঠানো হয়েছে",
  status_delivered: "ডেলিভারড",
  status_pending: "অপেক্ষমাণ",
  status_paid: "পরিশোধিত",
};

// ── Label mappers to the child components ────────────────────────────────────
function summaryLabels(S: Copy) {
  return {
    heading: S.sumHeading,
    course: S.sumCourse,
    book: S.sumBook,
    printed: S.sumPrinted,
    digital: S.sumDigital,
    by: S.sumBy,
    unitPrice: S.sumUnitPrice,
    quantity: S.sumQuantity,
    subtotal: S.sumSubtotal,
    total: S.sumTotal,
    payable: S.sumPayable,
    free: S.sumFree,
    save: S.sumSave,
    delivery: S.deliveryCharge,
    codNote: S.codConfirmNote,
    duration: S.sumDuration,
    preOrder: S.sumPreOrder,
  };
}

function shippingLabels(S: Copy) {
  return {
    heading: S.shipHeading,
    subtitle: S.shipSubtitle,
    name: S.shipName,
    namePh: S.shipNamePh,
    phone: S.shipPhone,
    phonePh: S.shipPhonePh,
    altPhone: S.shipAltPhone,
    altPhonePh: S.shipAltPhonePh,
    email: S.shipEmail,
    emailPh: S.shipEmailPh,
    address: S.shipAddress,
    addressPh: S.shipAddressPh,
    division: S.shipDivision,
    district: S.shipDistrict,
    upazila: S.shipUpazila,
    selectPh: S.shipSelectPh,
    pickDivisionFirst: S.shipSelectDistrictFirst,
    pickDistrictFirst: S.shipSelectUpazilaFirst,
    note: S.shipNote,
    notePh: S.shipNotePh,
    optional: S.shipOptional,
  };
}

function payModeLabels(S: Copy) {
  return {
    heading: S.payModeHeading,
    subtitle: S.payModeSubtitle,
    codTitle: S.codTitle,
    codText: S.codText,
    onlineTitle: S.onlineTitle,
    onlineText: S.onlineText,
    codUnavailable: S.codUnavailable,
    gatewayTitle: S.gatewayTitle,
    gatewayText: S.gatewayText,
    gatewayBadge: S.gatewayBadge,
  };
}

// Copy for the /payment/return screen. Exported so the return route can render
// in the buyer's language without duplicating the dictionary.
export function paymentReturnLabels(isBengali: boolean) {
  const S = isBengali ? BN : EN;
  return {
    loading: S.retLoading,
    successTitle: S.retSuccessTitle,
    successSub: S.retSuccessSub,
    failTitle: S.retFailTitle,
    failSub: S.retFailSub,
    cancelTitle: S.retCancelTitle,
    cancelSub: S.retCancelSub,
    refLabel: S.retRefLabel,
    tryAgain: S.retTryAgain,
    viewOrder: S.retViewOrder,
    // A buyer who paid without an account follows the order on the home page.
    trackOrder: S.trackByPhone,
    backToBooks: S.retBackToBooks,
  };
}

function channelName(S: Copy, id: ManualChannel): string {
  return id === "bkash" ? S.chBkash : id === "rocket" ? S.chRocket : S.chNagad;
}

function paymentSelLabels(S: Copy) {
  return {
    heading: S.payHeading,
    subtitle: S.paySubtitle,
    channelName: (id: ManualChannel) => channelName(S, id),
  };
}

function manualLabels(S: Copy) {
  return {
    heading: S.manualHeading,
    subtitle: S.manualSubtitle,
    sendTo: S.manualSendTo,
    copy: S.manualCopy,
    copied: S.manualCopied,
    txnId: S.manualTxn,
    txnIdPh: S.manualTxnPh,
    senderNumber: S.manualSender,
    senderNumberPh: S.manualSenderPh,
    sentAt: S.manualSentAt,
    note: S.manualNote,
    notePh: S.manualNotePh,
    optional: S.shipOptional,
    channelName: (id: ManualChannel) => channelName(S, id),
  };
}

function successLabels(S: Copy, bn: string) {
  return {
    bn,
    title: S.successTitle,
    courseSub: S.successCourseSub,
    bookDigitalSub: S.successBookDigitalSub,
    bookPrintedSub: S.successBookPrintedSub,
    refLabel: S.successRef,
    orderLabel: S.successOrder,
    paidLabel: S.successPaid,
    methodLabel: S.successMethod,
    statusLabel: S.successStatus,
    download: S.successDownload,
    downloading: S.successDownloading,
    downloadReady: S.successDownloadReady,
    goToCourses: S.successGoToCourses,
    shippingNote: S.successShippingNote,
    continueCourses: S.successContinueCourses,
    continueBooks: S.successContinueBooks,
    downloadErr: S.successDownloadErr,
    network: S.network,
    // Pending (manual payment awaiting verification)
    pendingTitle: S.pendingTitle,
    pendingCourseSub: S.pendingCourseSub,
    pendingBookDigitalSub: S.pendingBookDigitalSub,
    pendingBookPrintedSub: S.pendingBookPrintedSub,
    pendingRefLabel: S.pendingRefLabel,
    pendingChannelLabel: S.pendingChannelLabel,
    pendingStatusLabel: S.pendingStatusLabel,
    pendingStatusValue: S.pendingStatusValue,
    viewMyOrders: S.viewMyOrders,
    trackByPhone: S.trackByPhone,
    guestTrackNote: S.guestTrackNote,
    amountLabel: S.successPaid,
    // Cash on delivery
    codTitle: S.codSuccessTitle,
    codSub: S.codSuccessSub,
    codSubPreOrder: S.codSuccessSubPreOrder,
    codCollectLabel: S.codCollectLabel,
    codDeliveryLabel: S.deliveryCharge,
    codNextTitle: S.codNextTitle,
    codNext1: S.codNext1,
    codNext2: S.codNext2,
    codNext3: S.codNext3,
    codSupport: S.codSupport,
    // Pre-order
    preOrderTitle: S.preOrderShipTitle,
    preOrderShipOn: S.preOrderShipOn,
    preOrderGeneric: S.preOrderShipGeneric,
    preOrderSavedLabel: S.sumPreOrderSaved,
    channelName: (id: ManualChannel) => channelName(S, id),
    methodNames: {
      bkash: S.chBkash,
      rocket: S.chRocket,
      nagad: S.chNagad,
      sslcommerz: "SSLCommerz",
      manual: S.successMethod,
      cod: S.codTitle,
      free: S.sumFree,
      status_processing: S.status_processing,
      "status_access-granted": S.status_access_granted,
      status_shipped: S.status_shipped,
      status_delivered: S.status_delivered,
      status_pending: S.status_pending,
      status_paid: S.status_paid,
    } as Record<string, string>,
  };
}
