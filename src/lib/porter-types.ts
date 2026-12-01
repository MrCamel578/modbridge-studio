export const SOURCE_VERSIONS = ["1.21.4", "1.21.8", "1.21.11"] as const;
export const MAX_ATTEMPTS = 8;

export type JobStage =
  | "queued"
  | "preparing"
  | "remapping"
  | "decompiling"
  | "building"
  | "build_failed"
  | "fixing"
  | "success"
  | "error";

export type JobStatus = {
  stage: JobStage;
  attempt: number;
  src: string;
  tgt: string;
  fileName?: string;
  modName?: string;
  message?: string;
  errorCount?: number;
  errors?: { file: string; line: number; message: string }[];
  log: string[];
};
