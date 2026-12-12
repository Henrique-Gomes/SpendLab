"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { getJson, postJson } from "@/lib/client";
import {
  DEFAULT_MANUAL_FORM,
  LABEL_DEFAULTS_NOTE,
  MASTER_DATA_PATH,
  SUMMARY_PATH,
  TRANSACTIONS_PATH,
  buildManualTransaction,
  describeAccepted,
  describeIngestFailure,
  generateTransactionId,
  manualPipelineView,
  parseMasterData,
  type IngestFailure,
  type ManualPipelineView,
  type ManualTransactionForm,
} from "@/lib/manual-transaction";
import type {
  DataSummaryBody,
  IngestResponseBody,
  MasterDataBody,
} from "@/lib/services/types";
import {
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  inputClass,
  labelClass,
  monoClass,
} from "@/components/ui";

/**
 * The data screen's manual transaction builder (`manual-transaction`).
 *
 * One form, one transaction, one ledger call:
 *
 * 1. `GET /ledger/master-data` (through the `/ledger/*` rewrite) fills the
 *    employee and merchant selects with the seeded master data the ledger owns;
 * 2. the form collects amount, currency, occurrence time, description, and the
 *    story flag, and mints a transaction id;
 * 3. `POST /ledger/transactions` sends exactly one item and nothing else. The
 *    ledger validates, commits, and publishes a `TransactionCreated` event; the
 *    response is the accepted/rejected count.
 * 4. the builder then reads `GET /api/data/summary` for the numbers the 201
 *    cannot know — ledger count, feature rows, lag — and says whether the event
 *    has been applied or is still queued.
 *
 * What it never does: evaluate a policy (intake does not), persist anything in
 * the web app (the ledger owns the row), or change the intake rules. No label
 * field is sent because the ledger has none: labels are derived at read time
 * from the outcome replica, and this form records no observation.
 */

/** What the form has to show after a submit. */
export type ManualSubmitResult =
  | { status: "accepted"; transactionId: string; response: IngestResponseBody }
  | { status: "rejected"; transactionId: string; failure: IngestFailure }
  | { status: "invalid"; message: string };

const BANNER = {
  accepted: "border-emerald-200 bg-emerald-50 text-emerald-900",
  rejected: "border-rose-200 bg-rose-50 text-rose-900",
  invalid: "border-amber-200 bg-amber-50 text-amber-900",
} as const;

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <div className="mt-1">{children}</div>
      {hint ? <span className="mt-1 block text-[11px] text-slate-400">{hint}</span> : null}
    </label>
  );
}

/** A stat block: the pipeline numbers next to the accepted banner. */
function PipelineStat({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-xl bg-slate-50 p-3">
      <p className={eyebrowClass}>{label}</p>
      <p className="mt-1 text-sm font-semibold tabular-nums text-slate-900">{value}</p>
      <p className="mt-0.5 text-[11px] leading-4 text-slate-500">{detail}</p>
    </div>
  );
}

/** The pipeline snapshot, as the form shows it after a submission. */
export function ManualPipelineStats({ view }: { view: ManualPipelineView }) {
  return (
    <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
      <PipelineStat
        label="Ledger transactions"
        value={view.ledgerTransactions === null ? "—" : String(view.ledgerTransactions)}
        detail="Committed in the ledger"
      />
      <PipelineStat
        label="Feature rows"
        value={String(view.featureRows)}
        detail="Live rows in analytics"
      />
      <PipelineStat
        label="Lag"
        value={view.lag === null ? "—" : String(view.lag)}
        detail="Committed rows with no feature row"
      />
      <PipelineStat
        label="Processed events"
        value={String(view.processedEvents)}
        detail="Events the consumer applied"
      />
    </div>
  );
}

/**
 * The submit outcome: accepted, rejected, or invalid — plus the pipeline state.
 *
 * Exported so a render test can mark every state up without a server or a
 * browser: no hook runs here, and the refresh control is optional.
 */
export function ManualTransactionResult({
  result,
  pipeline,
  pipelineError,
  onRefresh,
  refreshing = false,
}: {
  result: ManualSubmitResult | null;
  pipeline: ManualPipelineView | null;
  pipelineError: string | null;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  if (result === null) {
    return (
      <div className={`${cardClass} mt-5 p-6`}>
        <p className="text-sm font-semibold text-slate-900">No transaction sent yet</p>
        <p className="mt-1 text-xs leading-5 text-slate-500">
          Submit once to send one real transaction through the ledger. The accepted response is
          the ledger&apos;s; the feature row appears after the consumer processes the event.
        </p>
      </div>
    );
  }

  if (result.status === "invalid") {
    return (
      <div className={`mt-5 rounded-xl border p-4 ${BANNER.invalid}`}>
        <p className="text-sm font-semibold">Fix the form — nothing was sent</p>
        <p className="mt-1 text-xs leading-5">{result.message}</p>
      </div>
    );
  }

  if (result.status === "rejected") {
    return (
      <div className={`mt-5 rounded-xl border p-4 ${BANNER.rejected}`}>
        <p className="text-sm font-semibold">
          Rejected by the ledger
          {result.failure.code === null ? "" : ` · ${result.failure.code}`}
        </p>
        <p className="mt-1 text-xs leading-5">{result.failure.message}</p>
        {result.failure.details.length > 0 ? (
          <ul className="mt-2 space-y-1 text-xs leading-5">
            {result.failure.details.map((detail, index) => (
              <li key={`${index}-${detail}`} className="font-mono text-[11px]">
                {detail}
              </li>
            ))}
          </ul>
        ) : null}
        <p className="mt-2 text-[11px] leading-5">
          No transaction is claimed as created.{" "}
          <span className="font-mono">{result.transactionId}</span> was not committed.
        </p>
      </div>
    );
  }

  const { response, transactionId } = result;
  const accepted = response.accepted > 0;
  return (
    <div className={`mt-5 rounded-xl border p-4 ${accepted ? BANNER.accepted : BANNER.invalid}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold">
            {accepted ? "Accepted by the ledger" : "Nothing was committed"} · accepted{" "}
            {response.accepted}, rejected {response.rejected}
          </p>
          <p className="mt-1 text-xs leading-5">{describeAccepted(response, pipeline)}</p>
          <p className="mt-1 text-[11px] leading-5">
            Transaction id <span className={`${monoClass} text-[11px]`}>{transactionId}</span>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a className={buttonSecondaryClass} href="#pipeline">
            View the pipeline
          </a>
          {onRefresh === undefined ? null : (
            <button
              className={buttonSecondaryClass}
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
            >
              {refreshing ? "Refreshing…" : "Refresh pipeline"}
            </button>
          )}
        </div>
      </div>

      {pipeline === null ? (
        <p className="mt-3 text-[11px] leading-5">
          {pipelineError === null
            ? "Pipeline state not read yet. Refresh to see the ledger count, feature rows, and lag."
            : `The pipeline could not be read: ${pipelineError}`}
        </p>
      ) : (
        <ManualPipelineStats view={pipeline} />
      )}
    </div>
  );
}

/** The data-screen builder: master-data selects, one payload, and its outcome. */
export function ManualTransactionBuilder() {
  const [master, setMaster] = useState<MasterDataBody | null>(null);
  const [masterError, setMasterError] = useState<string | null>(null);
  const [loadingMaster, setLoadingMaster] = useState(true);
  const [form, setForm] = useState<ManualTransactionForm>(DEFAULT_MANUAL_FORM);
  const [transactionId, setTransactionId] = useState(() => generateTransactionId());
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<ManualSubmitResult | null>(null);
  const [pipeline, setPipeline] = useState<ManualPipelineView | null>(null);
  const [pipelineError, setPipelineError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const update = <K extends keyof ManualTransactionForm>(
    key: K,
    value: ManualTransactionForm[K],
  ) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const loadMasterData = useCallback(async (): Promise<MasterDataBody> => {
    return parseMasterData(await getJson<unknown>(MASTER_DATA_PATH));
  }, []);

  const applyMasterData = useCallback((body: MasterDataBody) => {
    setMaster(body);
    setMasterError(null);
    // Default to the first seeded rows so the form is submittable immediately.
    setForm((current) => ({
      ...current,
      employeeId: current.employeeId || body.employees[0]?.id || "",
      merchantId: current.merchantId || body.merchants[0]?.id || "",
    }));
  }, []);

  // Load once on mount. The read is external (`GET /ledger/master-data`), so the
  // effect only starts it and applies the result in the promise callbacks; no
  // state is written synchronously while the effect body runs.
  useEffect(() => {
    let cancelled = false;
    loadMasterData()
      .then((body) => {
        if (!cancelled) applyMasterData(body);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setMaster(null);
          setMasterError(
            error instanceof Error ? error.message : "The ledger's master data could not be read.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMaster(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyMasterData, loadMasterData]);

  const retryMasterData = async () => {
    setLoadingMaster(true);
    setMasterError(null);
    try {
      applyMasterData(await loadMasterData());
    } catch (error) {
      setMaster(null);
      setMasterError(
        error instanceof Error ? error.message : "The ledger's master data could not be read.",
      );
    } finally {
      setLoadingMaster(false);
    }
  };

  const refreshPipeline = useCallback(async () => {
    setRefreshing(true);
    setPipelineError(null);
    try {
      const summary = await getJson<DataSummaryBody>(SUMMARY_PATH);
      setPipeline(manualPipelineView(summary));
    } catch (error) {
      setPipeline(null);
      setPipelineError(
        error instanceof Error ? error.message : "The pipeline state could not be read.",
      );
    } finally {
      setRefreshing(false);
    }
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (master === null) {
      setResult({ status: "invalid", message: "The ledger's master data is not loaded." });
      return;
    }

    const built = buildManualTransaction(form, master, transactionId);
    if (!built.ok) {
      setResult({ status: "invalid", message: built.message });
      return;
    }

    const submittedId = built.request.transactions[0].id;
    setSubmitting(true);
    setResult(null);
    setPipeline(null);
    setPipelineError(null);
    try {
      const response = await postJson<IngestResponseBody>(TRANSACTIONS_PATH, built.request);
      setResult({ status: "accepted", transactionId: submittedId, response });
      // The next submission is a new transaction: re-posting this id would be a
      // row-level duplicate reject, not a second row.
      setTransactionId(generateTransactionId());
      await refreshPipeline();
    } catch (error) {
      setResult({
        status: "rejected",
        transactionId: submittedId,
        failure: describeIngestFailure(error),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const resetForm = () => {
    setForm({
      ...DEFAULT_MANUAL_FORM,
      employeeId: master?.employees[0]?.id ?? "",
      merchantId: master?.merchants[0]?.id ?? "",
    });
    setTransactionId(generateTransactionId());
    setResult(null);
    setPipeline(null);
    setPipelineError(null);
  };

  const selectedEmployee = master?.employees.find((row) => row.id === form.employeeId);
  const selectedMerchant = master?.merchants.find((row) => row.id === form.merchantId);

  return (
    <section className={`${cardClass} p-6`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>Manual transaction</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
            Send one real transaction
          </h2>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-slate-500">
            Selects a seeded employee and merchant from the ledger, posts exactly one
            transaction through {" "}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">
              POST /ledger/transactions
            </code>
            , and shows the accepted response next to the live pipeline. It is ingested, not
            evaluated: no policy runs and nothing is stored in the web app.
          </p>
        </div>
        <Link className={buttonSecondaryClass} href="/simulator/one">
          Evaluate a what-if instead
        </Link>
      </div>

      {masterError === null ? null : (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs leading-5 text-rose-800">
          <p className="font-semibold">The ledger&apos;s master data could not be read</p>
          <p className="mt-1">{masterError}</p>
          <button
            className={`${buttonSecondaryClass} mt-2`}
            type="button"
            onClick={() => void retryMasterData()}
            disabled={loadingMaster}
          >
            {loadingMaster ? "Retrying…" : "Retry master data"}
          </button>
        </div>
      )}

      <form className="mt-5 space-y-4" onSubmit={submit}>
        <div className="grid gap-4 lg:grid-cols-2">
          <Field
            label="Employee"
            hint={
              selectedEmployee === undefined
                ? "Seeded employees the ledger already holds"
                : `${selectedEmployee.departmentName} · ${selectedEmployee.seniority} · ${selectedEmployee.country}`
            }
          >
            <select
              className={inputClass}
              value={form.employeeId}
              onChange={(event) => update("employeeId", event.target.value)}
              disabled={master === null}
            >
              {master === null ? <option value="">Loading employees…</option> : null}
              {(master?.employees ?? []).map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employee.name} · {employee.departmentName} · {employee.seniority} ·{" "}
                  {employee.country}
                </option>
              ))}
            </select>
          </Field>

          <Field
            label="Merchant"
            hint={
              selectedMerchant === undefined
                ? "Seeded merchants the ledger already holds"
                : `${selectedMerchant.category} · ${selectedMerchant.country}` +
                  (selectedMerchant.approvedVendor ? " · approved vendor" : "")
            }
          >
            <select
              className={inputClass}
              value={form.merchantId}
              onChange={(event) => update("merchantId", event.target.value)}
              disabled={master === null}
            >
              {master === null ? <option value="">Loading merchants…</option> : null}
              {(master?.merchants ?? []).map((merchant) => (
                <option key={merchant.id} value={merchant.id}>
                  {merchant.name} · {merchant.category} · {merchant.country}
                  {merchant.approvedVendor ? " · approved" : ""}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Amount (USD)">
            <input
              className={inputClass}
              inputMode="decimal"
              value={form.amount}
              onChange={(event) => update("amount", event.target.value)}
            />
          </Field>
          <Field label="Currency">
            <input
              className={inputClass}
              value={form.currency}
              onChange={(event) => update("currency", event.target.value.toUpperCase())}
            />
          </Field>
          <Field label="Occurrence time (UTC)" hint="Pick a 2025 date to be inside the seeded replay window.">
            <input
              className={inputClass}
              type="datetime-local"
              value={form.occurredAt}
              onChange={(event) => update("occurredAt", event.target.value)}
            />
          </Field>
          <Field label="Description" hint="At most 500 characters.">
            <input
              className={inputClass}
              maxLength={500}
              value={form.description}
              onChange={(event) => update("description", event.target.value)}
            />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300"
              checked={form.isStory}
              onChange={(event) => update("isStory", event.target.checked)}
            />
            Story transaction
          </label>
          <div className="rounded-xl border border-slate-200 bg-white px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-400">
                Transaction id
              </span>
              <button
                className="text-[11px] font-semibold text-slate-500 transition hover:text-slate-900"
                type="button"
                onClick={() => setTransactionId(generateTransactionId())}
              >
                New id
              </button>
            </div>
            <p className={`mt-1 ${monoClass} text-[11px] text-slate-700`}>{transactionId}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            className={buttonPrimaryClass}
            type="submit"
            disabled={submitting || master === null}
          >
            {submitting ? "Sending…" : "Send transaction"}
          </button>
          <button className={buttonSecondaryClass} type="button" onClick={resetForm}>
            Reset form
          </button>
          <span className="text-[11px] text-slate-500">
            One transaction per submission · accepted is not the same as consumed
          </span>
        </div>
      </form>

      <p className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] leading-5 text-slate-600">
        <span className="font-semibold text-slate-700">No observation by design.</span>{" "}
        {LABEL_DEFAULTS_NOTE}
      </p>

      <ManualTransactionResult
        result={result}
        pipeline={pipeline}
        pipelineError={pipelineError}
        onRefresh={() => void refreshPipeline()}
        refreshing={refreshing}
      />

      <p className="mt-3 text-[11px] leading-5 text-slate-500">
        A reset removes the manual transaction with the rest of the seeded state. The panel above
        the builder is the server-rendered pipeline view; it catches up on the next page load.
      </p>
    </section>
  );
}
