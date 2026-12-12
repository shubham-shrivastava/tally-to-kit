/** Tally payloads built from the documented example. */
import tallyFixture from "../fixtures/tally/form-response-all-types.json";

type TallyBody = typeof tallyFixture.body;

/** Question keys from the documented example payload. */
export const K = {
  email: "question_w4Q4Xn",
  text: "question_3EKz4n",
  number: "question_nr5yNw",
  phone: "question_3jZaa3",
  multipleChoice: "question_3qL4Gm",
  checkboxes: "question_wQ1K7w",
  dropdown: "question_n9BqQm",
  multiSelect: "question_meMqem",
  hidden: "question_mVGEg3_8b5711e3-f6a2-4e25-9e68-5d730598c681",
  rating: "question_m6L8kw",
  fileUpload: "question_nW2ONw",
} as const;

export const OPT = {
  swimming: "cb33303b-4e9d-4bb3-8b51-f16acbf573fe",
  skiing: "b42d4e8c-bdb6-4c82-b749-906706c251ff",
  soccer: "9bbb6bd7-1e3b-4e48-b4b9-a221d5aad87e",
  golf: "f75280b0-4311-42dd-8542-e76b54b2ad15",
  surf: "00a9c1c2-ff96-43d1-8d68-2e109f689680",
  hard: "6010d529-62a5-484d-bb03-dcbcbfc76f0b",
  inProgress: "e7bfbbc6-c2e6-4821-8670-72ed1cb31cd5",
} as const;

export interface SubmissionOpts {
  submissionId?: string;
  email?: string | null;
  text?: string;
  number?: number;
  eventId?: string;
  checkboxes?: string[];
  hidden?: string;
  /** Extra change to the body. */
  edit?: (b: TallyBody) => void;
}

let counter = 0;

/** A Tally webhook body as a string. */
export function submission(opts: SubmissionOpts = {}): string {
  const b = structuredClone(tallyFixture.body);
  b.eventId = opts.eventId ?? crypto.randomUUID();
  b.data.submissionId = b.data.responseId =
    opts.submissionId ?? `sub${++counter}x${Math.floor(Math.random() * 1e6)}`;
  for (const f of b.data.fields as Array<{ key: string; value: unknown }>) {
    if (f.key === K.email)
      f.value = opts.email === undefined ? "alice@example.com" : opts.email;
    if (f.key === K.text && opts.text !== undefined) f.value = opts.text;
    if (f.key === K.number && opts.number !== undefined) f.value = opts.number;
    if (f.key === K.checkboxes && opts.checkboxes) f.value = opts.checkboxes;
    if (f.key === K.hidden && opts.hidden !== undefined) f.value = opts.hidden;
  }
  opts.edit?.(b);
  return JSON.stringify(b);
}

/** Tally's signing, done here with Web Crypto, independently of the app's verifier. */
export async function tallySign(secret: string, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(raw),
  );
  return new Uint8Array(signature).toBase64();
}
