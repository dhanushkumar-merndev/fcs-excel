/**
 * AI calling: what the CRM tells the voice agent about a lead, which details it asks the agent to
 * collect, and how the agent's answers and outcomes read back in the CRM. Pure functions, used on
 * the server (placing calls) and in the browser (the lead page).
 */
import { formatCalendarDate } from "@/lib/domain/format";
import { guestRangeLabel, humanizeCode, serviceTypeLabel } from "@/lib/domain/labels";

/** The lead fields the dispatcher sends along (see ai_dispatch_claim). */
export type AiLead = {
  id: string;
  customer_name: string;
  phone_e164: string;
  occasion_code: string | null;
  menu_code: string | null;
  guest_range: string | null;
  event_date: string | null;
  event_date_raw: string | null;
  event_address: string | null;
  service_type: string | null;
  budget_inr: number | string | null;
};

/** Outcomes the voice backend reports (services/crm.rs), plus phone statuses for unanswered calls. */
const OUTCOME_LABELS: Record<string, string> = {
  ANSWERED_QUALIFIED: "Interested",
  CALLBACK_REQUESTED: "Asked for a call back",
  NOT_INTERESTED: "Not interested",
  DO_NOT_CALL: "Asked not to be called",
  WRONG_NUMBER: "Wrong number",
  NO_RESPONSE: "Picked up, said nothing",
  VOICEMAIL: "Voicemail",
  NO_ANSWER: "No answer",
  BUSY: "Busy",
  FAILED: "Call failed",
  CANCEL: "Cancelled",
  TIMEOUT: "No answer",
};

export type AiTone = "good" | "warn" | "bad" | "neutral";

export function aiOutcomeLabel(call: { status: string; outcome: string | null; error?: string | null }) {
  if (call.status === "dialing") return "Ringing";
  if (call.status === "in_call") return "On the call";
  if (call.status === "failed") return "Couldn't call";
  return (call.outcome && OUTCOME_LABELS[call.outcome]) ?? (call.status === "no_answer" ? "No answer" : "Talked");
}

export function aiOutcomeTone(call: { status: string; outcome: string | null }): AiTone {
  if (call.status === "dialing" || call.status === "in_call") return "neutral";
  if (call.status === "failed") return "bad";
  switch (call.outcome) {
    case "ANSWERED_QUALIFIED":
    case "CALLBACK_REQUESTED":
      return "good";
    case "NOT_INTERESTED":
    case "DO_NOT_CALL":
    case "WRONG_NUMBER":
      return "bad";
    default:
      return call.status === "done" ? "good" : "warn";
  }
}

/**
 * Details the agent's answers are read into after the call. They add nothing to the agent's prompt
 * (callFacts says what to ask), so the agent set up on the voice dashboard must not collect the
 * same keys itself.
 */
export const EXTRACT_FIELDS = [
  {
    key: "call_outcome",
    label: "Call outcome",
    type: "choice",
    description:
      "How the call ended for the sale. ANSWERED_QUALIFIED: the customer wants a chef or catering and shared event details (occasion, date, guests, place or menu). " +
      "CALLBACK_REQUESTED: they said it is not a good time, were busy, said just \"no\" to talking now, or asked to be called later. " +
      "NOT_INTERESTED: they do not want the service or already arranged it. DO_NOT_CALL: they asked never to be called again. " +
      "WRONG_NUMBER: not this customer. NO_RESPONSE: nobody spoke. VOICEMAIL: an answering machine. When unsure, never pick ANSWERED_QUALIFIED.",
    options: ["ANSWERED_QUALIFIED", "CALLBACK_REQUESTED", "NOT_INTERESTED", "DO_NOT_CALL", "WRONG_NUMBER", "NO_RESPONSE", "VOICEMAIL"],
  },
  { key: "occasion", label: "Occasion", type: "text", description: "What the event is, e.g. birthday, house party, wedding." },
  { key: "event_date", label: "Event date", type: "date", description: "The date of the event." },
  { key: "guests", label: "Guests", type: "number", description: "How many people will eat." },
  { key: "location", label: "Location", type: "text", description: "Area and city of the event." },
  {
    key: "service_type",
    label: "Service",
    type: "choice",
    description: "A chef who cooks at their place, or full catering.",
    options: ["chef_on_demand", "catering"],
  },
  { key: "menu", label: "Menu", type: "text", description: "Veg, non-veg, cuisines or dishes they want." },
  { key: "budget", label: "Budget (INR)", type: "number", description: "The customer's budget in rupees." },
] as const;

/** Per-call instructions: who this customer is and what we already know. */
export function callFacts(lead: AiLead): string {
  const known: string[] = [];
  if (lead.occasion_code) known.push(`occasion: ${humanizeCode(lead.occasion_code)}`);
  if (lead.event_date) known.push(`event date: ${formatCalendarDate(lead.event_date)}`);
  else if (lead.event_date_raw) known.push(`event date as they wrote it: "${lead.event_date_raw}"`);
  if (lead.guest_range) known.push(`guests: ${guestRangeLabel(lead.guest_range)}`);
  if (lead.event_address) known.push(`location: ${lead.event_address}`);
  if (lead.service_type) known.push(`service: ${serviceTypeLabel(lead.service_type)}`);
  if (lead.menu_code) known.push(`menu: ${humanizeCode(lead.menu_code)}`);
  if (lead.budget_inr !== null && lead.budget_inr !== "") known.push(`budget: ₹${lead.budget_inr}`);

  return [
    `You are calling ${lead.customer_name.trim() || "the customer"}, who filled in our enquiry form for a chef or catering.`,
    known.length ? `From the form we know ${known.join("; ")}. Confirm these briefly.` : "The form told us nothing about the event yet.",
    "Find out what is still missing: the occasion, the event date, how many guests, the location, whether they want a chef at their place or full catering, veg or non-veg, and their budget.",
    "If they are interested, tell them our team will send the quote on WhatsApp and call them back. If now is a bad time, ask when to call back.",
    "Language: speak English. The only other languages you may use are Hindi (hi-IN) and Kannada (kn-IN): switch with the switch_language tool only when the customer asks for one of them or clearly cannot follow English. Never switch to any other language; if asked, say politely that you can talk in English, Hindi or Kannada. If the customer asks for English at any point, call switch_language with en-IN straight away and reply in English. Ignore background voices.",
  ].join("\n");
}

export type Suggestion = {
  field: "occasion_code" | "event_date" | "guest_range" | "event_address" | "service_type" | "menu_code" | "budget_inr";
  label: string;
  /** Value as the Edit details form takes it. */
  value: string;
  /** Value as shown to people. */
  display: string;
};

const text = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const same = (a: string | null | undefined, b: string) => (a ?? "").trim().toLowerCase() === b.trim().toLowerCase();

/** What the agent heard that differs from the lead, ready for "Apply" (never applied by itself). */
export function suggestedDetails(answers: Record<string, unknown> | null | undefined, lead: Partial<AiLead>): Suggestion[] {
  const a = answers ?? {};
  const out: Suggestion[] = [];

  const occasion = text(a.occasion);
  if (occasion && !same(humanizeCode(lead.occasion_code ?? null), occasion) && !same(lead.occasion_code, occasion)) {
    out.push({ field: "occasion_code", label: "Occasion", value: occasion, display: occasion });
  }
  const date = text(a.event_date).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date !== lead.event_date) {
    out.push({ field: "event_date", label: "Event date", value: date, display: formatCalendarDate(date) });
  }
  const guests = Number(a.guests);
  if (Number.isFinite(guests) && guests > 0 && guests < 100000 && guestRangeLabel(lead.guest_range ?? null) !== String(Math.round(guests))) {
    const n = String(Math.round(guests));
    out.push({ field: "guest_range", label: "Guests", value: n, display: n });
  }
  const location = text(a.location);
  if (location && !same(lead.event_address, location)) {
    out.push({ field: "event_address", label: "Address", value: location, display: location });
  }
  const service = text(a.service_type);
  if ((service === "chef_on_demand" || service === "catering") && service !== lead.service_type) {
    out.push({ field: "service_type", label: "Service", value: service, display: serviceTypeLabel(service) });
  }
  const menu = text(a.menu);
  if (menu && !same(humanizeCode(lead.menu_code ?? null), menu) && !same(lead.menu_code, menu)) {
    out.push({ field: "menu_code", label: "Menu", value: menu, display: menu });
  }
  const budget = Number(a.budget);
  if (Number.isFinite(budget) && budget > 0 && budget < 100_000_000 && Number(lead.budget_inr ?? NaN) !== budget) {
    out.push({ field: "budget_inr", label: "Budget", value: String(budget), display: `₹${budget.toLocaleString("en-IN")}` });
  }
  return out;
}

/** "1m 04s" */
export function formatDuration(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined || seconds < 0) return null;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

const LANGUAGES: Record<string, string> = {
  "en-IN": "English",
  "hi-IN": "Hindi",
  "kn-IN": "Kannada",
  "ta-IN": "Tamil",
  "te-IN": "Telugu",
  "ml-IN": "Malayalam",
};

export const languageLabel = (code: string | null | undefined) => (code ? (LANGUAGES[code] ?? code) : null);
