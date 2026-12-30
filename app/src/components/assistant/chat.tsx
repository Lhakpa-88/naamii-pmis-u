"use client";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import type { ProposalValue, ProposalView } from "@/lib/assistant/proposals";
import type { ImportOutcome } from "@/lib/entry/import";
import { Card, CardHeader } from "@/components/ui/card";

/**
 * The assistant chat. The conversation lives in this component only (nothing
 * is stored on the server). A change the assistant prepares arrives as a
 * proposal card; it is saved only when the person presses Apply, which sends
 * the signed proposal to /api/assistant/apply.
 */

export interface ExamplePrompt { label: string; text: string; /** Send at once (a question) or put in the message box to complete (a change). */ send: boolean }

type ProposalStatus = "pending" | "applying" | "applied" | "failed" | "discarded";
interface ProposalState { view: ProposalView; status: ProposalStatus; outcome: ImportOutcome | null; error: string | null }
interface ChatItem { id: number; role: "user" | "assistant"; content: string; proposals: ProposalState[] }

const NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

function cell(v: ProposalValue | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return typeof v === "number" ? NUMBER.format(v) : v;
}

const PROPOSAL_NOTE: Record<ProposalStatus, string> = {
  pending: "the person has not applied it yet",
  applying: "the person has not applied it yet",
  applied: "the person applied it; it is saved",
  failed: "it could not be applied; nothing was saved",
  discarded: "the person discarded it; nothing was saved",
};

/** The conversation as sent to the server: text only, with a note on what became of each proposal. */
function toHistory(items: ChatItem[]): { role: "user" | "assistant"; content: string }[] {
  return items.map((m) => ({
    role: m.role,
    content: [m.content, ...m.proposals.map((p) => `[Proposal card shown: “${p.view.summary}” — ${PROPOSAL_NOTE[p.status]}.]`)].join("\n\n"),
  }));
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = await res.json();
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The server's own message when it sent one; otherwise a plain explanation. */
function problem(res: Response, data: Record<string, unknown> | null): string {
  if (data && typeof data.error === "string") return data.error;
  if (res.redirected || res.status === 401) return "Your session has ended. Sign in again, then come back to this page.";
  return "The assistant could not answer. Try again.";
}

export function AssistantChat({ canPropose, maxChars, examples }: { canPropose: boolean; maxChars: number; examples: ExamplePrompt[] }) {
  const router = useRouter();
  const [items, setItems] = useState<ChatItem[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextId = useRef(1);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Keep the newest message in view.
  useEffect(() => { endRef.current?.scrollIntoView({ block: "nearest" }); }, [items, pending, error]);

  /** Ask the assistant to answer the conversation as it stands (its last message is the person's). */
  async function ask(conversation: ChatItem[]) {
    setError(null);
    setPending(true);
    try {
      const res = await fetch("/api/assistant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: toHistory(conversation) }) });
      const data = await readJson(res);
      if (!res.ok || !data || typeof data.reply !== "string") { setError(problem(res, data)); return; }
      const views = Array.isArray(data.proposals) ? (data.proposals as ProposalView[]) : [];
      const reply: ChatItem = { id: nextId.current++, role: "assistant", content: data.reply, proposals: views.map((view) => ({ view, status: "pending", outcome: null, error: null })) };
      setItems((cur) => [...cur, reply]);
    } catch {
      setError("PMIS could not be reached. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  function send(text: string) {
    const content = text.trim();
    if (!content || pending) return;
    if (content.length > maxChars) { setError(`Your message is too long (maximum ${NUMBER.format(maxChars)} characters).`); return; }
    const conversation: ChatItem[] = [...items, { id: nextId.current++, role: "user", content, proposals: [] }];
    setItems(conversation);
    setInput("");
    void ask(conversation);
  }

  const onSubmit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); send(input); };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter starts a new line. (Not while an input method is still composing.)
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(input); }
  };

  function pickExample(ex: ExamplePrompt) {
    if (ex.send) { send(ex.text); return; }
    setInput(ex.text);
    inputRef.current?.focus();
  }

  function setProposal(itemId: number, proposalId: string, change: Partial<ProposalState>) {
    setItems((cur) => cur.map((m) => (m.id !== itemId ? m : { ...m, proposals: m.proposals.map((p) => (p.view.id === proposalId ? { ...p, ...change } : p)) })));
  }

  async function apply(itemId: number, p: ProposalState) {
    setProposal(itemId, p.view.id, { status: "applying", error: null });
    try {
      const res = await fetch("/api/assistant/apply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: p.view.token }) });
      const data = await readJson(res);
      if (data && Array.isArray(data.sheets) && Array.isArray(data.issues)) {
        const outcome = data as unknown as ImportOutcome;
        const saved = res.ok && outcome.ok;
        setProposal(itemId, p.view.id, { status: saved ? "applied" : "failed", outcome });
        if (saved) router.refresh(); // the rest of PMIS (header, other pages) picks up the new data
        return;
      }
      // Not an import outcome: the proposal was refused before it reached the importer. It stays as it was.
      setProposal(itemId, p.view.id, { status: "pending", error: problem(res, data) });
    } catch {
      setProposal(itemId, p.view.id, { status: "pending", error: "PMIS could not be reached. Nothing was saved. Try again." });
    }
  }

  // Discarding forgets the signed proposal, so it cannot be applied afterwards.
  const discard = (itemId: number, p: ProposalState) => setProposal(itemId, p.view.id, { status: "discarded", error: null, view: { ...p.view, token: "" } });

  const reset = () => { setItems([]); setError(null); setInput(""); inputRef.current?.focus(); };
  const lastIsUser = items.length > 0 && items[items.length - 1].role === "user";

  return (
    <Card>
      <CardHeader
        title="Conversation"
        subtitle="Kept in this browser tab only — it is gone when you leave the page."
        action={items.length ? <button type="button" onClick={reset} disabled={pending} className="rounded-md border border-cool-300 bg-white px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-cool-100 disabled:opacity-60">New conversation</button> : undefined}
      />

      <div role="log" aria-live="polite" aria-relevant="additions text" aria-label="Conversation with the assistant" tabIndex={0} className="flex h-[min(60vh,620px)] min-h-[320px] flex-col gap-4 overflow-y-auto px-5 py-4">
        {items.length === 0 ? (
          <div className="m-auto max-w-xl text-center">
            <p className="text-[15px] font-medium text-ink">What would you like to know?</p>
            <p className="mt-1 text-[13px] text-grey">
              {canPropose
                ? "Ask a question in your own words, or ask for a change such as a new milestone or an updated forecast. You will be shown every change before anything is saved."
                : "Ask a question in your own words, for example about budgets, spending, milestones or risks."}
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {examples.map((ex) => (
                <button key={ex.label} type="button" onClick={() => pickExample(ex)} disabled={pending} className="rounded-full border border-cool-300 bg-white px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-cool-100 disabled:opacity-60">{ex.label}</button>
              ))}
            </div>
          </div>
        ) : null}

        {items.map((m) => (
          <div key={m.id} className={`flex flex-col gap-2 ${m.role === "user" ? "items-end" : "items-start"}`}>
            <div className={`max-w-[85%] whitespace-pre-wrap break-words rounded-card px-4 py-2.5 text-[13.5px] leading-relaxed ${m.role === "user" ? "bg-ink text-white" : "border border-cool-200 bg-cool-100 text-ink"}`}>
              <span className="sr-only">{m.role === "user" ? "You: " : "Assistant: "}</span>
              {m.content}
            </div>
            {m.proposals.map((p) => <ProposalCard key={p.view.id} p={p} onApply={() => apply(m.id, p)} onDiscard={() => discard(m.id, p)} />)}
          </div>
        ))}

        {pending ? <p role="status" className="text-[12.5px] text-grey">The assistant is working…</p> : null}
        {error ? (
          <div role="alert" className="rounded-md border border-critical/30 bg-critical/5 px-3 py-2 text-[13px] text-critical">
            {error}
            {lastIsUser && !pending ? <button type="button" onClick={() => void ask(items)} className="ml-3 font-semibold underline">Try again</button> : null}
          </div>
        ) : null}
        <div ref={endRef} />
      </div>

      <form onSubmit={onSubmit} className="border-t border-cool-200 px-5 py-4">
        <label htmlFor="assistant-message" className="text-[13px] font-medium text-ink">Your message</label>
        <div className="mt-1.5 flex items-end gap-2">
          <textarea
            id="assistant-message" ref={inputRef} name="message" rows={2} value={input} maxLength={maxChars}
            onChange={(e) => setInput(e.target.value)} onKeyDown={onKeyDown} aria-describedby="assistant-message-hint"
            placeholder="e.g. What is the utilisation of each of my projects?"
            className="block min-h-[44px] w-full resize-y rounded-md border border-cool-300 bg-white px-3 py-2 text-[13.5px] text-ink placeholder:text-cool focus:border-ink focus:outline-none"
          />
          <button type="submit" disabled={pending || !input.trim()} className="rounded-md bg-ink px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-ink-700 disabled:opacity-60">Send</button>
        </div>
        <p id="assistant-message-hint" className="mt-1.5 text-[12px] text-grey">
          Press Enter to send, Shift+Enter for a new line.
          {input.length > maxChars * 0.9 ? <span className="tnum"> {NUMBER.format(input.length)} of {NUMBER.format(maxChars)} characters.</span> : null}
          {" "}Answers come from an AI model: check figures that matter against the project pages.
        </p>
      </form>
    </Card>
  );
}

const STATUS_PILL: Record<ProposalStatus, { text: string; tone: string }> = {
  pending: { text: "Not saved yet", tone: "bg-warning/10 text-[#7a4f00]" },
  applying: { text: "Saving…", tone: "bg-cool-100 text-ink" },
  applied: { text: "Applied", tone: "bg-good/10 text-good" },
  failed: { text: "Not applied", tone: "bg-critical/10 text-critical" },
  discarded: { text: "Discarded", tone: "bg-cool-100 text-grey" },
};

/** One proposed change: what would be saved, row by row, with Apply and Discard. */
function ProposalCard({ p, onApply, onDiscard }: { p: ProposalState; onApply: () => void; onDiscard: () => void }) {
  const { view, status, outcome } = p;
  const open = status === "pending" || status === "applying";
  const pill = STATUS_PILL[status];
  const saved = outcome ? outcome.sheets.reduce((n, s) => n + s.inserted + s.updated, 0) : 0;
  return (
    <section aria-label={`Proposed change: ${view.summary}`} className="w-full max-w-[min(100%,760px)] rounded-card border border-cool-300 bg-white">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-cool-200 px-4 py-3">
        <div>
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-grey">Proposed change</h3>
          <p className="mt-0.5 text-[13.5px] font-medium text-ink">{view.summary}</p>
        </div>
        <span className={`rounded-full px-2 py-0.5 text-[12px] font-medium ${pill.tone}`}>{pill.text}</span>
      </header>

      {status !== "discarded" ? view.sheets.map((s) => (
        <div key={s.sheet} className="border-b border-cool-200">
          <p className="px-4 pt-3 text-[12.5px] text-grey">
            <span className="font-semibold text-ink">{s.sheet}</span> — {s.rows} row{s.rows === 1 ? "" : "s"}: {s.toAdd} to add, {s.toUpdate} to update
          </p>
          <div className="max-h-[260px] overflow-auto px-4 pb-3 pt-2">
            <table className="w-full text-[12.5px]">
              <thead className="bg-cool-100 text-[11.5px] uppercase tracking-wide text-grey">
                <tr>{s.columns.map((c) => <th key={c.key} scope="col" className="whitespace-nowrap px-3 py-1.5 text-left font-semibold">{c.header}</th>)}</tr>
              </thead>
              <tbody>
                {s.records.map((r, i) => (
                  <tr key={i} className="border-t border-cool-200 align-top">
                    {s.columns.map((c) => <td key={c.key} className={`px-3 py-1.5 text-ink ${typeof r[c.key] === "number" ? "tnum" : ""}`}>{cell(r[c.key]) || <span className="text-cool">—</span>}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )) : null}

      <div className="px-4 py-3" aria-live="polite">
        {open ? (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={onApply} disabled={status === "applying"} className="rounded-md bg-ink px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-ink-700 disabled:opacity-60">Apply</button>
            <button type="button" onClick={onDiscard} disabled={status === "applying"} className="rounded-md border border-cool-300 bg-white px-3.5 py-2 text-[13px] font-medium text-ink hover:bg-cool-100 disabled:opacity-60">Discard</button>
            <span className="text-[12px] text-grey">
              {status === "applying" ? "Saving…" : `The rows above are exactly what will be saved; a blank (—) leaves the stored value as it is. Nothing is saved until you press Apply. Can be applied until ${TIME.format(new Date(view.expiresAt))}.`}
            </span>
          </div>
        ) : null}
        {p.error ? <p role="alert" className="mt-2 rounded-md border border-critical/30 bg-critical/5 px-3 py-2 text-[13px] text-critical">{p.error}</p> : null}

        {status === "applied" ? (
          <p className="rounded-md border border-good/30 bg-good/10 px-3 py-2 text-[13px] font-semibold text-good">
            Applied. {saved} row{saved === 1 ? "" : "s"} saved{outcome ? ` (${outcome.sheets.map((s) => `${s.sheet}: ${s.inserted} added, ${s.updated} updated`).join("; ")})` : ""}.
          </p>
        ) : null}
        {status === "discarded" ? <p className="text-[13px] text-grey">Discarded. Nothing was saved.</p> : null}
        {status === "failed" && outcome ? (
          <div className="rounded-md border border-critical/30 bg-critical/5 px-3 py-2 text-[13px] text-critical">
            <p className="font-semibold">{outcome.issuesTotal} problem{outcome.issuesTotal === 1 ? "" : "s"} found — nothing was saved. Ask the assistant to prepare the change again.</p>
            <ul className="mt-1 list-disc pl-5 text-ink">
              {outcome.issues.slice(0, 20).map((i, n) => <li key={n}>{[i.sheet, i.row ? `row ${i.row - 1}` : null, i.field].filter(Boolean).join(" · ")}{i.sheet || i.field ? ": " : ""}{i.message}</li>)}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
