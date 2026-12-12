/**
 * Pure batch validation for `POST /transactions`.
 *
 * The whole batch is validated before anything reaches the database, and a
 * single bad row fails the batch (strict interpretation of the spec): the route
 * returns 400 and persists nothing. The only row-level reject this intake
 * implements is an id that is already committed in the ledger, which the writer
 * reports as `rejected` after the batch has passed validation.
 *
 * The parser also enforces referenced master data: every department, employee,
 * and merchant referenced by the batch must be described consistently wherever
 * it appears. Conflicts are reported as validation issues, so the request fails
 * before any write.
 */

import {
  COUNTRY_PATTERN,
  CURRENCY_PATTERN,
  DEFAULT_CURRENCY,
  DEFAULT_OUTCOME_SOURCE,
  DEFAULT_RISK_OUTCOME,
  DEFAULT_RISK_TYPE,
  ID_PATTERN,
  ISO_TIMESTAMP_PATTERN,
  MAX_AMOUNT_CENTS,
  MAX_DESCRIPTION_LENGTH,
  MAX_ID_LENGTH,
  MAX_LABEL_FIELD_LENGTH,
  MAX_NAME_LENGTH,
  MAX_RISK_SCORE,
  OUTCOME_SOURCES,
  OUTCOME_SOURCES_BY_LABEL,
  RISK_OUTCOMES,
  type IngestBatch,
  type IngestDepartment,
  type IngestEmployee,
  type IngestMerchant,
  type IngestTransaction,
  type OutcomeSource,
  type ParseResult,
  type RiskOutcome,
  type ValidationIssue,
} from "./contract.js";

/**
 * Cap on reported issues. A pathological batch must not produce a response
 * larger than the request; the message still reports the full issue count.
 */
const MAX_REPORTED_ISSUES = 100;

const BODY_KEYS = new Set(["transactions"]);

const TRANSACTION_KEYS = new Set([
  "id",
  "occurredAt",
  "amountCents",
  "currency",
  "description",
  "isStory",
  "employee",
  "merchant",
  "riskOutcome",
  "riskType",
  "outcomeSource",
  "labelMaturedAt",
  "riskScore",
  "riskEngineVersion",
  "riskScoreAsOf",
]);

const EMPLOYEE_KEYS = new Set(["id", "name", "departmentId", "departmentName", "seniority", "country"]);

const MERCHANT_KEYS = new Set(["id", "name", "category", "country", "approvedVendor"]);

type LabelFields = Pick<
  IngestTransaction,
  "riskOutcome" | "riskType" | "outcomeSource" | "labelMaturedAt"
>;

type RiskFields = Pick<IngestTransaction, "riskScore" | "riskEngineVersion" | "riskScoreAsOf">;

interface MasterEntry<T> {
  value: T;
  /** Zero-based row the value first appeared on, for conflict messages. */
  row: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRiskOutcome(value: string): value is RiskOutcome {
  return (RISK_OUTCOMES as readonly string[]).includes(value);
}

function isOutcomeSource(value: string): value is OutcomeSource {
  return (OUTCOME_SOURCES as readonly string[]).includes(value);
}

function sameEmployee(a: IngestEmployee, b: IngestEmployee): boolean {
  return (
    a.name === b.name &&
    a.departmentId === b.departmentId &&
    a.seniority === b.seniority &&
    a.country === b.country
  );
}

function sameMerchant(a: IngestMerchant, b: IngestMerchant): boolean {
  return (
    a.name === b.name &&
    a.category === b.category &&
    a.country === b.country &&
    a.approvedVendor === b.approvedVendor
  );
}

class BatchParser {
  private readonly issues: ValidationIssue[] = [];
  private issueCount = 0;
  private readonly seenIds = new Map<string, number>();
  private readonly departments = new Map<string, MasterEntry<IngestDepartment>>();
  private readonly employees = new Map<string, MasterEntry<IngestEmployee>>();
  private readonly merchants = new Map<string, MasterEntry<IngestMerchant>>();

  parse(body: unknown): ParseResult {
    if (!isRecord(body)) {
      return this.invalid("request body must be a JSON object");
    }

    this.rejectUnknownKeys(body, BODY_KEYS, "", undefined, undefined);

    const rows = body.transactions;
    if (!Array.isArray(rows)) {
      return this.invalid("`transactions` must be an array");
    }
    if (rows.length === 0) {
      return {
        ok: false,
        code: "EMPTY_BATCH",
        message: "`transactions` must contain at least one transaction",
        issues: [],
      };
    }

    const transactions: IngestTransaction[] = [];
    for (let index = 0; index < rows.length; index++) {
      const transaction = this.parseTransaction(rows[index], index);
      if (transaction !== undefined) {
        transactions.push(transaction);
      }
    }

    if (this.issueCount > 0) {
      return {
        ok: false,
        code: "INVALID_BATCH",
        message: `${this.issueCount} validation issue(s) in the batch; nothing was persisted`,
        issues: this.issues,
      };
    }

    return {
      ok: true,
      batch: {
        transactions,
        departments: [...this.departments.values()].map((entry) => entry.value),
        employees: [...this.employees.values()].map((entry) => entry.value),
        merchants: [...this.merchants.values()].map((entry) => entry.value),
      },
    };
  }

  private invalid(message: string): ParseResult {
    return {
      ok: false,
      code: "INVALID_BATCH",
      message,
      issues: [{ message }],
    };
  }

  private issue(
    index: number | undefined,
    transactionId: string | undefined,
    field: string | undefined,
    message: string,
  ): void {
    this.issueCount += 1;
    if (this.issues.length >= MAX_REPORTED_ISSUES) {
      return;
    }
    const issue: ValidationIssue = { message };
    if (index !== undefined) issue.index = index;
    if (transactionId !== undefined) issue.transactionId = transactionId;
    if (field !== undefined) issue.field = field;
    this.issues.push(issue);
  }

  private rejectUnknownKeys(
    object: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    prefix: string,
    index: number | undefined,
    transactionId: string | undefined,
  ): void {
    for (const key of Object.keys(object)) {
      if (!allowed.has(key)) {
        this.issue(
          index,
          transactionId,
          `${prefix}${key}`,
          `unknown field "${prefix}${key}"; analytics-only or derived fields do not belong to the ledger`,
        );
      }
    }
  }

  private readId(
    value: unknown,
    field: string,
    index: number,
    transactionId: string | undefined,
  ): string | undefined {
    if (typeof value !== "string") {
      this.issue(index, transactionId, field, `${field} must be a string`);
      return undefined;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      this.issue(index, transactionId, field, `${field} must not be empty`);
      return undefined;
    }
    if (trimmed.length > MAX_ID_LENGTH || !ID_PATTERN.test(trimmed)) {
      this.issue(
        index,
        transactionId,
        field,
        `${field} must start with a letter or digit and contain only letters, digits, ".", "_", ":", or "-" (max ${MAX_ID_LENGTH} characters)`,
      );
      return undefined;
    }
    return trimmed;
  }

  private readString(
    value: unknown,
    field: string,
    maxLength: number,
    index: number,
    transactionId: string | undefined,
  ): string | undefined {
    if (typeof value !== "string") {
      this.issue(index, transactionId, field, `${field} must be a string`);
      return undefined;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      this.issue(index, transactionId, field, `${field} must not be empty`);
      return undefined;
    }
    if (trimmed.length > maxLength) {
      this.issue(index, transactionId, field, `${field} must be at most ${maxLength} characters`);
      return undefined;
    }
    return trimmed;
  }

  private readPatternString(
    value: unknown,
    field: string,
    pattern: RegExp,
    hint: string,
    index: number,
    transactionId: string | undefined,
  ): string | undefined {
    const text = this.readString(value, field, MAX_ID_LENGTH, index, transactionId);
    if (text === undefined) {
      return undefined;
    }
    if (!pattern.test(text)) {
      this.issue(index, transactionId, field, `${field} must be ${hint}`);
      return undefined;
    }
    return text;
  }

  private readTimestamp(
    value: unknown,
    field: string,
    index: number,
    transactionId: string | undefined,
  ): Date | undefined {
    if (typeof value !== "string") {
      this.issue(index, transactionId, field, `${field} must be an ISO 8601 timestamp string`);
      return undefined;
    }
    if (!ISO_TIMESTAMP_PATTERN.test(value)) {
      this.issue(index, transactionId, field, `${field} must be an ISO 8601 timestamp with a timezone, e.g. "2025-01-14T10:32:00.000Z"`);
      return undefined;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      this.issue(index, transactionId, field, `${field} is not a valid date`);
      return undefined;
    }
    return date;
  }

  private readInteger(
    value: unknown,
    field: string,
    min: number,
    max: number,
    index: number,
    transactionId: string | undefined,
  ): number | undefined {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      this.issue(index, transactionId, field, `${field} must be an integer`);
      return undefined;
    }
    if (value < min || value > max) {
      this.issue(index, transactionId, field, `${field} must be between ${min} and ${max}`);
      return undefined;
    }
    return value;
  }

  private readBoolean(
    value: unknown,
    field: string,
    index: number,
    transactionId: string | undefined,
  ): boolean | undefined {
    if (typeof value !== "boolean") {
      this.issue(index, transactionId, field, `${field} must be a boolean`);
      return undefined;
    }
    return value;
  }

  private parseTransaction(raw: unknown, index: number): IngestTransaction | undefined {
    const before = this.issueCount;
    if (!isRecord(raw)) {
      this.issue(index, undefined, undefined, "transaction must be a JSON object");
      return undefined;
    }

    const rawId = typeof raw.id === "string" ? raw.id.trim() : undefined;
    const transactionId = rawId !== undefined && rawId.length > 0 ? rawId : undefined;
    this.rejectUnknownKeys(raw, TRANSACTION_KEYS, "", index, transactionId);

    const id = this.readId(raw.id, "id", index, transactionId);
    const occurredAt = this.readTimestamp(raw.occurredAt, "occurredAt", index, transactionId);
    const amountCents = this.readInteger(
      raw.amountCents,
      "amountCents",
      1,
      MAX_AMOUNT_CENTS,
      index,
      transactionId,
    );
    const currency =
      raw.currency === undefined
        ? DEFAULT_CURRENCY
        : this.readPatternString(
            raw.currency,
            "currency",
            CURRENCY_PATTERN,
            "a three-letter uppercase ISO 4217 code",
            index,
            transactionId,
          );
    const description = this.readString(
      raw.description,
      "description",
      MAX_DESCRIPTION_LENGTH,
      index,
      transactionId,
    );
    const isStory =
      raw.isStory === undefined
        ? false
        : this.readBoolean(raw.isStory, "isStory", index, transactionId);
    const employee = this.parseEmployee(raw.employee, index, transactionId);
    const merchant = this.parseMerchant(raw.merchant, index, transactionId);
    const label = this.parseLabel(raw, index, transactionId);
    const risk = this.parseRisk(raw, index, transactionId);

    if (id !== undefined) {
      const firstRow = this.seenIds.get(id);
      if (firstRow !== undefined) {
        this.issue(
          index,
          id,
          "id",
          `id "${id}" duplicates the transaction on row ${firstRow + 1}; submit each transaction once`,
        );
      } else {
        this.seenIds.set(id, index);
      }
    }

    if (
      this.issueCount > before ||
      id === undefined ||
      occurredAt === undefined ||
      amountCents === undefined ||
      currency === undefined ||
      description === undefined ||
      isStory === undefined ||
      employee === undefined ||
      merchant === undefined ||
      label === undefined ||
      risk === undefined
    ) {
      return undefined;
    }

    this.recordMasterData(employee, merchant, index, id);

    return {
      id,
      occurredAt,
      amountCents,
      currency,
      description,
      isStory,
      employee,
      merchant,
      ...label,
      ...risk,
    };
  }

  private parseEmployee(
    raw: unknown,
    index: number,
    transactionId: string | undefined,
  ): IngestEmployee | undefined {
    const before = this.issueCount;
    if (!isRecord(raw)) {
      this.issue(index, transactionId, "employee", "employee must be a JSON object");
      return undefined;
    }
    this.rejectUnknownKeys(raw, EMPLOYEE_KEYS, "employee.", index, transactionId);

    const id = this.readId(raw.id, "employee.id", index, transactionId);
    const name = this.readString(raw.name, "employee.name", MAX_NAME_LENGTH, index, transactionId);
    const departmentId = this.readId(raw.departmentId, "employee.departmentId", index, transactionId);
    const departmentName = this.readString(
      raw.departmentName,
      "employee.departmentName",
      MAX_NAME_LENGTH,
      index,
      transactionId,
    );
    const seniority = this.readString(
      raw.seniority,
      "employee.seniority",
      MAX_LABEL_FIELD_LENGTH,
      index,
      transactionId,
    );
    const country = this.readPatternString(
      raw.country,
      "employee.country",
      COUNTRY_PATTERN,
      "a two-letter uppercase ISO 3166-1 country code",
      index,
      transactionId,
    );

    if (
      this.issueCount > before ||
      id === undefined ||
      name === undefined ||
      departmentId === undefined ||
      departmentName === undefined ||
      seniority === undefined ||
      country === undefined
    ) {
      return undefined;
    }
    return { id, name, departmentId, departmentName, seniority, country };
  }

  private parseMerchant(
    raw: unknown,
    index: number,
    transactionId: string | undefined,
  ): IngestMerchant | undefined {
    const before = this.issueCount;
    if (!isRecord(raw)) {
      this.issue(index, transactionId, "merchant", "merchant must be a JSON object");
      return undefined;
    }
    this.rejectUnknownKeys(raw, MERCHANT_KEYS, "merchant.", index, transactionId);

    const id = this.readId(raw.id, "merchant.id", index, transactionId);
    const name = this.readString(raw.name, "merchant.name", MAX_NAME_LENGTH, index, transactionId);
    const category = this.readString(
      raw.category,
      "merchant.category",
      MAX_LABEL_FIELD_LENGTH,
      index,
      transactionId,
    );
    const country = this.readPatternString(
      raw.country,
      "merchant.country",
      COUNTRY_PATTERN,
      "a two-letter uppercase ISO 3166-1 country code",
      index,
      transactionId,
    );
    const approvedVendor =
      raw.approvedVendor === undefined
        ? false
        : this.readBoolean(raw.approvedVendor, "merchant.approvedVendor", index, transactionId);

    if (
      this.issueCount > before ||
      id === undefined ||
      name === undefined ||
      category === undefined ||
      country === undefined ||
      approvedVendor === undefined
    ) {
      return undefined;
    }
    return { id, name, category, country, approvedVendor };
  }

  private parseLabel(
    raw: Record<string, unknown>,
    index: number,
    transactionId: string | undefined,
  ): LabelFields | undefined {
    const before = this.issueCount;

    let riskOutcome: RiskOutcome = DEFAULT_RISK_OUTCOME;
    if (raw.riskOutcome !== undefined) {
      if (typeof raw.riskOutcome !== "string" || !isRiskOutcome(raw.riskOutcome.trim())) {
        this.issue(
          index,
          transactionId,
          "riskOutcome",
          `riskOutcome must be one of ${RISK_OUTCOMES.join(", ")}`,
        );
      } else {
        riskOutcome = raw.riskOutcome.trim() as RiskOutcome;
      }
    }

    const riskType =
      raw.riskType === undefined
        ? DEFAULT_RISK_TYPE
        : this.readString(raw.riskType, "riskType", MAX_LABEL_FIELD_LENGTH, index, transactionId);

    let outcomeSource: OutcomeSource = DEFAULT_OUTCOME_SOURCE;
    if (raw.outcomeSource !== undefined) {
      if (typeof raw.outcomeSource !== "string" || !isOutcomeSource(raw.outcomeSource.trim())) {
        this.issue(
          index,
          transactionId,
          "outcomeSource",
          `outcomeSource must be one of ${OUTCOME_SOURCES.join(", ")}`,
        );
      } else {
        outcomeSource = raw.outcomeSource.trim() as OutcomeSource;
      }
    }

    let labelMaturedAt: Date | null = null;
    if (raw.labelMaturedAt !== undefined && raw.labelMaturedAt !== null) {
      const parsedMaturedAt = this.readTimestamp(
        raw.labelMaturedAt,
        "labelMaturedAt",
        index,
        transactionId,
      );
      if (parsedMaturedAt !== undefined) {
        labelMaturedAt = parsedMaturedAt;
      }
    }

    if (this.issueCount > before) {
      return undefined;
    }

    if (riskOutcome === "unknown") {
      if (outcomeSource !== "pending") {
        this.issue(
          index,
          transactionId,
          "outcomeSource",
          'outcomeSource must be "pending" when riskOutcome is "unknown"',
        );
      }
    } else {
      if (!OUTCOME_SOURCES_BY_LABEL[riskOutcome].includes(outcomeSource)) {
        this.issue(
          index,
          transactionId,
          "outcomeSource",
          `outcomeSource must be one of ${OUTCOME_SOURCES_BY_LABEL[riskOutcome].join(", ")} when riskOutcome is "${riskOutcome}"`,
        );
      }
      if (labelMaturedAt === null) {
        this.issue(
          index,
          transactionId,
          "labelMaturedAt",
          `labelMaturedAt is required when riskOutcome is "${riskOutcome}"`,
        );
      }
    }

    if (this.issueCount > before || riskType === undefined) {
      return undefined;
    }
    return { riskOutcome, riskType, outcomeSource, labelMaturedAt };
  }

  private parseRisk(
    raw: Record<string, unknown>,
    index: number,
    transactionId: string | undefined,
  ): RiskFields | undefined {
    const before = this.issueCount;

    let riskScore: number | null = null;
    if (raw.riskScore !== undefined && raw.riskScore !== null) {
      const parsedScore = this.readInteger(
        raw.riskScore,
        "riskScore",
        0,
        MAX_RISK_SCORE,
        index,
        transactionId,
      );
      if (parsedScore !== undefined) {
        riskScore = parsedScore;
      }
    }

    let riskEngineVersion: string | null = null;
    if (raw.riskEngineVersion !== undefined && raw.riskEngineVersion !== null) {
      const parsedVersion = this.readString(
        raw.riskEngineVersion,
        "riskEngineVersion",
        MAX_LABEL_FIELD_LENGTH,
        index,
        transactionId,
      );
      if (parsedVersion !== undefined) {
        riskEngineVersion = parsedVersion;
      }
    }

    let riskScoreAsOf: Date | null = null;
    if (raw.riskScoreAsOf !== undefined && raw.riskScoreAsOf !== null) {
      const parsedAsOf = this.readTimestamp(
        raw.riskScoreAsOf,
        "riskScoreAsOf",
        index,
        transactionId,
      );
      if (parsedAsOf !== undefined) {
        riskScoreAsOf = parsedAsOf;
      }
    }

    if (this.issueCount > before) {
      return undefined;
    }

    const provided = [riskScore, riskEngineVersion, riskScoreAsOf].filter(
      (value) => value !== null,
    ).length;
    if (provided > 0 && provided < 3) {
      this.issue(
        index,
        transactionId,
        "riskScore",
        "riskScore, riskEngineVersion, and riskScoreAsOf must be provided together",
      );
      return undefined;
    }

    return { riskScore, riskEngineVersion, riskScoreAsOf };
  }

  private recordMasterData(
    employee: IngestEmployee,
    merchant: IngestMerchant,
    index: number,
    transactionId: string,
  ): void {
    const department = this.departments.get(employee.departmentId);
    if (department === undefined) {
      this.departments.set(employee.departmentId, {
        value: { id: employee.departmentId, name: employee.departmentName },
        row: index,
      });
    } else if (department.value.name !== employee.departmentName) {
      this.issue(
        index,
        transactionId,
        "employee.departmentName",
        `department "${employee.departmentId}" is "${department.value.name}" on row ${department.row + 1}; the batch must describe it consistently`,
      );
    }

    const existingEmployee = this.employees.get(employee.id);
    if (existingEmployee === undefined) {
      this.employees.set(employee.id, { value: employee, row: index });
    } else if (!sameEmployee(existingEmployee.value, employee)) {
      this.issue(
        index,
        transactionId,
        "employee",
        `employee "${employee.id}" conflicts with the employee on row ${existingEmployee.row + 1}; the batch must describe master data consistently`,
      );
    }

    const existingMerchant = this.merchants.get(merchant.id);
    if (existingMerchant === undefined) {
      this.merchants.set(merchant.id, { value: merchant, row: index });
    } else if (!sameMerchant(existingMerchant.value, merchant)) {
      this.issue(
        index,
        transactionId,
        "merchant",
        `merchant "${merchant.id}" conflicts with the merchant on row ${existingMerchant.row + 1}; the batch must describe master data consistently`,
      );
    }
  }
}

/** Validate and normalize a `POST /transactions` body. Pure: no I/O. */
export function parseIngestRequest(body: unknown): ParseResult {
  return new BatchParser().parse(body);
}

/** Deduplicate the master data referenced by already-validated rows. */
export function collectMasterData(transactions: readonly IngestTransaction[]): Pick<
  IngestBatch,
  "departments" | "employees" | "merchants"
> {
  const departments = new Map<string, IngestDepartment>();
  const employees = new Map<string, IngestEmployee>();
  const merchants = new Map<string, IngestMerchant>();

  for (const transaction of transactions) {
    if (!departments.has(transaction.employee.departmentId)) {
      departments.set(transaction.employee.departmentId, {
        id: transaction.employee.departmentId,
        name: transaction.employee.departmentName,
      });
    }
    if (!employees.has(transaction.employee.id)) {
      employees.set(transaction.employee.id, transaction.employee);
    }
    if (!merchants.has(transaction.merchant.id)) {
      merchants.set(transaction.merchant.id, transaction.merchant);
    }
  }

  return {
    departments: [...departments.values()],
    employees: [...employees.values()],
    merchants: [...merchants.values()],
  };
}

/**
 * Build a validated batch from in-process rows. The deterministic seed loader
 * (task 3.5) uses this to feed the ingest service without an HTTP hop.
 */
export function createIngestBatch(transactions: IngestTransaction[]): IngestBatch {
  return { transactions, ...collectMasterData(transactions) };
}
