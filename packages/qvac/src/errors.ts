export type QvacErrorCode =
  | "QVAC_CLOSED"
  | "QVAC_LOAD_FAILED"
  | "QVAC_COMPLETION_FAILED"
  | "QVAC_COMPLETION_TIMEOUT"
  | "QVAC_CANCEL_FAILED"
  | "QVAC_INVALID_OUTPUT"
  | "QVAC_UNLOAD_FAILED"
  | "QVAC_INPUT_INVALID"
  | "QVAC_RULE_CARD_INVALID"
  | "QVAC_RULE_PATH_INVALID"
  | "QVAC_RULES_FAILED";

export class QvacError extends Error {
  readonly code: QvacErrorCode;

  constructor(code: QvacErrorCode, message: string) {
    super(message);
    this.name = "QvacError";
    this.code = code;
  }
}
