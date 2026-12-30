/**
 * Staff rules (business rule, not UI): how a contract end date is read.
 * One definition, used by the staff pages, the project team table and the
 * assistant, so a contract is "ending soon" in the same way everywhere.
 */
import { daysRemaining } from "./calculations.js";

/** A contract that ends within this many days is flagged for renewal. */
export const CONTRACT_WARNING_DAYS = 60;

export type ContractStatus = "open_ended" | "active" | "ending_soon" | "ended";

export interface ContractState {
  status: ContractStatus;
  /** Days until the contract ends (negative once it has ended); null when there is no end date. */
  daysLeft: number | null;
}

export function contractState(contractEnd: string | null, today: Date): ContractState {
  const daysLeft = daysRemaining(contractEnd, today);
  if (daysLeft === null) return { status: "open_ended", daysLeft: null };
  if (daysLeft < 0) return { status: "ended", daysLeft };
  return { status: daysLeft <= CONTRACT_WARNING_DAYS ? "ending_soon" : "active", daysLeft };
}

export const CONTRACT_STATUS_LABEL: Record<ContractStatus, string> = {
  open_ended: "No end date",
  active: "Active",
  ending_soon: "Ending soon",
  ended: "Ended",
};

/**
 * How a person's name is compared: titles, case, punctuation and spaces are
 * ignored, so "Dr. A. Person" and "a person" are the same person. The database
 * applies the same rule (app.name_key) when it links team members to staff.
 */
export function personKey(name: string): string {
  return name.trim().toLowerCase().replace(/^((dr|mr|mrs|ms|miss|prof|er)(\.\s*|\s+))+/, "").replace(/[^a-z0-9]/g, "");
}
