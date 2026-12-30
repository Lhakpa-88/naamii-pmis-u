import { canEnterData } from "@naamii/core";
import { requireUser } from "@/lib/auth/current-user";
import { env } from "@/lib/env";
import { ASSISTANT_OFF_MESSAGE, MAX_USER_CHARS } from "@/lib/assistant/run";
import { AssistantChat, type ExamplePrompt } from "@/components/assistant/chat";
import { PageHeader } from "@/components/ui/page-header";

export const metadata = { title: "Assistant" };

const QUESTIONS: ExamplePrompt[] = [
  { label: "Summarise my portfolio", text: "Give me a short summary of the projects I can see: how many are active, the total budget, what has been spent and the overall utilisation.", send: true },
  { label: "Which projects are at risk?", text: "Which of my projects are at risk, and why?", send: true },
  { label: "Milestones due soon", text: "Which milestones are overdue or due in the next 30 days?", send: true },
];

// Changes need the person's own details, so these fill the message box instead of sending.
const CHANGES: ExamplePrompt[] = [
  { label: "Update a forecast…", text: "Set the forecast of project <code> for <month> to <amount>.", send: false },
  { label: "Add a milestone…", text: "Add a milestone to project <code>: <name>, due <date>.", send: false },
];

/**
 * Chat with the PMIS assistant. It reads as the signed-in person (Row Level
 * Security applies) and can only propose changes, which the person applies.
 */
export default async function AssistantPage() {
  const user = await requireUser();
  const enabled = env.anthropicApiKey !== null;
  const canPropose = canEnterData(user.role);

  return (
    <>
      <PageHeader
        title="Assistant"
        subtitle={canPropose
          ? "Ask about the projects you can see, or ask for a change. The assistant sees exactly what you see in PMIS, and a change is saved only after you have checked it and pressed Apply."
          : "Ask about the projects you can see. The assistant sees exactly what you see in PMIS."}
        crumbs={[{ label: "NAAMII", href: "/" }, { label: "Assistant" }]}
      />

      {enabled ? (
        <AssistantChat canPropose={canPropose} maxChars={MAX_USER_CHARS} examples={canPropose ? [...QUESTIONS, ...CHANGES] : QUESTIONS} />
      ) : (
        <div role="status" className="rounded-card border border-warning/40 bg-warning/10 px-5 py-3 text-[13px] text-ink">
          {ASSISTANT_OFF_MESSAGE} (ANTHROPIC_API_KEY). Everything else in PMIS works as usual.
        </div>
      )}
    </>
  );
}
