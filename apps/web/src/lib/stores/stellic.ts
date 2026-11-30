import { writable } from "svelte/store";

/** Result of the last Export to Stellic, shown by the StellicExport modal. */
export type StellicExportResult = {
    added: string[];
    skipped: { code: string; reason: string }[];
    failed: { code: string; reason: string }[];
    prereqWarnings: { code: string; missing: string; message: string }[];
    replaced: { code: string; by: string }[];
    keptExisting: { code: string; conflictsWith: string }[];
    sectionNotes: { code: string; message: string }[];
    prereqQuestions: { code: string; missing: string; message: string }[];
    prereqDeclined: string[];
    sessionExpired: boolean;
};

export const stellicExportResult = writable<StellicExportResult | null>(null);

/** A Junction course whose sections overlap a course already in Stellic. */
export type StellicConflict = {
    id: string;
    junctionCode: string;
    existingCode: string;
    when: string;
};

/** A course Stellic refused because its prerequisites are not met. */
export type StellicPrereqQuestion = {
    code: string;
    missing: string;
    message: string;
};

/**
 * The question the StellicConflict modal is asking: a schedule conflict
 * ("use the Junction schedule?") or unmet prerequisites ("add anyway?").
 * `answer` is called once: true = yes, false = no, null = the student
 * closed the popup.
 */
export const stellicConflictPrompt = writable<
    | ({
          index: number;
          total: number;
          answer: (yes: boolean | null) => void;
      } & (
          | { kind: "conflict"; conflict: StellicConflict }
          | { kind: "prereq"; question: StellicPrereqQuestion }
      ))
    | null
>(null);
