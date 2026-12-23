"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, getToken, money, formatDate } from "@/lib/api";
import AppShell from "@/components/app-shell";
import {
  Plus, RefreshCw, Search, Package, Users, FileText,
  Wallet, Bell, Mic, CheckCircle, XCircle, Upload,
  Square, Trash2, AudioLines, AlertCircle, CalendarDays,
  Receipt, ChevronDown, ChevronUp
} from "lucide-react";

type Kind =
  | "customers"
  | "invoices"
  | "payments"
  | "inventory"
  | "reminders"
  | "voice";

const config = {
  customers: {
    title: "Customers",
    subtitle: "Manage your business customers.",
    endpoint: "/api/customers",
    icon: Users,
  },
  invoices: {
    title: "Invoices",
    subtitle: "Create and manage customer invoices.",
    endpoint: "/api/invoices",
    icon: FileText,
  },
  payments: {
    title: "Payments",
    subtitle: "Record and track received payments.",
    endpoint: "/api/payments",
    icon: Wallet,
  },
  inventory: {
    title: "Inventory",
    subtitle: "Manage stock and monitor low-stock items.",
    endpoint: "/api/stock",
    icon: Package,
  },
  reminders: {
    title: "Reminders",
    subtitle: "Send payment reminders to customers.",
    endpoint: "/api/reminders",
    icon: Bell,
  },
  voice: {
    title: "Voice Assistant",
    subtitle: "Give commands in your preferred language.",
    endpoint: "/api/voice",
    icon: Mic,
  },
};

const inputClass =
  "w-full rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm outline-none focus:border-emerald-500";

const buttonClass =
  "inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50";

const MAX_AUDIO_SIZE = 5 * 1024 * 1024;

const AUDIO_ACCEPT =
  "audio/webm,audio/ogg,audio/wav,audio/mpeg,audio/mp4,.webm,.ogg,.wav,.mp3,.m4a";

function Field({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  required = true,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: string;
  required?: boolean;
}) {
  return (
    <label className="block space-y-2">
      <span className="text-sm font-semibold text-gray-700">{label}</span>
      <input
        type={type}
        required={required}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={inputClass}
      />
    </label>
  );
}

function SelectField({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <label className="block space-y-2">
      <span className="text-sm font-semibold text-gray-700">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={inputClass}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/* -------------------------------------------------------------------------- */
/* Voice execution result helpers                                             */
/* -------------------------------------------------------------------------- */

function getExecutionEntries(command: any): any[] {
  const execution = command?.executionResult;

  if (!execution) return [];

  if (Array.isArray(execution.results)) {
    return execution.results;
  }

  if (Array.isArray(execution)) {
    return execution;
  }

  return [];
}

function findResultArray(value: any, depth = 0): any[] {
  if (!value || depth > 5) return [];

  if (Array.isArray(value)) {
    if (value.every((item) => item && typeof item === "object")) {
      return value;
    }

    return [];
  }

  if (typeof value !== "object") return [];

  const preferredKeys = [
    "invoices",
    "items",
    "records",
    "customers",
    "payments",
    "data",
    "rows",
  ];

  for (const key of preferredKeys) {
    if (Array.isArray(value[key])) {
      return value[key];
    }
  }

  for (const nested of Object.values(value)) {
    if (nested && typeof nested === "object") {
      const found = findResultArray(nested, depth + 1);
      if (found.length) return found;
    }
  }

  return [];
}

function formatResultValue(value: any): string {
  if (value === null || value === undefined) return "—";

  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }

  if (typeof value === "object") {
    return JSON.stringify(value);
  }

  return String(value);
}

function resultLabel(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function isMoneyKey(key: string): boolean {
  return /amount|total|price|balance|paid|due|discount|revenue|sales/i.test(
    key
  );
}

function getInvoiceRows(value: any): any[] {
  const rows = findResultArray(value);

  return rows.filter((row) => {
    if (!row || typeof row !== "object") return false;

    return Boolean(
      row.invoiceNumber ||
      row.invoiceId ||
      row.balanceDue !== undefined ||
      row.total !== undefined ||
      row.customerName
    );
  });
}

function ExecutionData({ value, actionType }: {
  value: any;
  actionType: string;
}) {
  const [showDetails, setShowDetails] = useState(false);

  if (value === null || value === undefined) {
    return (
      <p className="text-sm text-gray-500">
        The action completed, but did not return displayable data.
      </p>
    );
  }

  const invoiceRows = getInvoiceRows(value);
  const rows = findResultArray(value);

  const isInvoiceAction = /INVOICE/i.test(actionType);

  if (invoiceRows.length > 0 || (isInvoiceAction && rows.length > 0)) {
    const invoices = invoiceRows.length > 0 ? invoiceRows : rows;

    const total = invoices.reduce(
      (sum, invoice) => sum + Number(invoice.total ?? 0),
      0
    );

    const outstanding = invoices.reduce(
      (sum, invoice) => sum + Number(invoice.balanceDue ?? 0),
      0
    );

    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-gray-100 bg-white p-4">
            <p className="text-xs text-gray-500">Invoices found</p>
            <p className="mt-1 text-2xl font-bold text-gray-900">
              {invoices.length}
            </p>
          </div>

          <div className="rounded-xl border border-gray-100 bg-white p-4">
            <p className="text-xs text-gray-500">Total invoice value</p>
            <p className="mt-1 text-xl font-bold text-gray-900">
              {money(total)}
            </p>
          </div>

          <div className="rounded-xl border border-gray-100 bg-white p-4">
            <p className="text-xs text-gray-500">Outstanding balance</p>
            <p className="mt-1 text-xl font-bold text-amber-700">
              {money(outstanding)}
            </p>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
          <div className="border-b border-gray-100 px-4 py-3">
            <h4 className="font-semibold text-gray-800">
              Invoice details
            </h4>
          </div>

          <div className="divide-y divide-gray-100">
            {invoices.map((invoice: any, index: number) => (
              <div
                key={invoice.id ?? invoice._id ?? invoice.invoiceId ?? index}
                className="flex flex-wrap items-center justify-between gap-4 p-4"
              >
                <div className="min-w-0">
                  <p className="font-semibold text-gray-900">
                    {invoice.invoiceNumber ??
                      invoice.invoiceId ??
                      `Invoice ${index + 1}`}
                  </p>

                  <p className="mt-1 text-sm text-gray-500">
                    {invoice.customerName ??
                      invoice.customer?.name ??
                      invoice.customerPhone ??
                      "Customer"}
                  </p>

                  <p className="mt-1 text-xs text-gray-400">
                    {invoice.createdAt || invoice.date
                      ? formatDate(invoice.createdAt ?? invoice.date)
                      : ""}
                  </p>
                </div>

                <div className="text-right">
                  <p className="font-bold text-gray-900">
                    {money(invoice.total ?? invoice.amount ?? 0)}
                  </p>

                  {invoice.balanceDue !== undefined && (
                    <p className="mt-1 text-xs text-amber-700">
                      Due: {money(invoice.balanceDue)}
                    </p>
                  )}

                  {invoice.status && (
                    <span className="mt-1 inline-block rounded-full bg-gray-100 px-2 py-1 text-xs capitalize text-gray-600">
                      {String(invoice.status).replaceAll("_", " ")}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (rows.length > 0) {
    return (
      <div className="space-y-2">
        {rows.map((row: any, index: number) => (
          <div
            key={row.id ?? row._id ?? index}
            className="rounded-xl border border-gray-100 bg-white p-4"
          >
            <div className="flex flex-wrap justify-between gap-3">
              <p className="font-semibold text-gray-900">
                {row.name ??
                  row.customerName ??
                  row.itemName ??
                  row.invoiceNumber ??
                  row.title ??
                  `Result ${index + 1}`}
              </p>

              {row.amount !== undefined && (
                <p className="font-bold">{money(row.amount)}</p>
              )}
            </div>

            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {Object.entries(row)
                .filter(([key]) => !["_id", "__v"].includes(key))
                .slice(0, 8)
                .map(([key, item]) => (
                  <p key={key} className="text-xs text-gray-500">
                    <span className="font-semibold text-gray-700">
                      {resultLabel(key)}:
                    </span>{" "}
                    {isMoneyKey(key) && typeof item === "number"
                      ? money(item)
                      : formatResultValue(item)}
                  </p>
                ))}
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (typeof value === "object") {
    const entries = Object.entries(value).filter(
      ([key]) => !["_id", "__v"].includes(key)
    );

    return (
      <div className="rounded-xl border border-gray-100 bg-white p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          {entries.map(([key, item]) => (
            <div key={key}>
              <p className="text-xs font-medium text-gray-400">
                {resultLabel(key)}
              </p>
              <p className="mt-1 break-words text-sm font-semibold text-gray-800">
                {isMoneyKey(key) && typeof item === "number"
                  ? money(item)
                  : formatResultValue(item)}
              </p>
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={() => setShowDetails(!showDetails)}
          className="mt-4 inline-flex items-center gap-2 text-xs font-semibold text-emerald-700"
        >
          {showDetails ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          {showDetails ? "Hide raw response" : "View raw response"}
        </button>

        {showDetails && (
          <pre className="mt-3 max-h-72 overflow-auto rounded-lg bg-gray-950 p-4 text-xs text-green-300">
            {JSON.stringify(value, null, 2)}
          </pre>
        )}
      </div>
    );
  }

  return (
    <p className="text-sm text-gray-700">
      {formatResultValue(value)}
    </p>
  );
}

function VoiceExecutionResults({ command }: { command: any }) {
  const entries = getExecutionEntries(command);

  if (!command) return null;

  const commandStatus = String(command.status ?? "").toLowerCase();

  const succeeded = commandStatus === "executed";
  const failed = commandStatus === "failed";

  if (!command.executionResult && !failed) return null;

  return (
    <section className="mb-7 overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
      <div
        className={`flex flex-wrap items-center justify-between gap-3 p-5 ${
          failed ? "bg-red-50" : "bg-emerald-50"
        }`}
      >
        <div className="flex items-center gap-3">
          <div
            className={`rounded-xl p-2 ${
              failed
                ? "bg-red-100 text-red-700"
                : "bg-emerald-100 text-emerald-700"
            }`}
          >
            {failed ? <XCircle size={22} /> : <CheckCircle size={22} />}
          </div>

          <div>
            <h2 className="font-bold text-gray-900">
              {failed ? "Command execution failed" : "Command Results"}
            </h2>
            <p className="mt-1 text-xs text-gray-500">
              {command.englishText || command.transcript || "Voice command"}
            </p>
          </div>
        </div>

        <span
          className={`rounded-full px-3 py-1 text-xs font-bold capitalize ${
            failed
              ? "bg-red-100 text-red-700"
              : "bg-emerald-100 text-emerald-700"
          }`}
        >
          {commandStatus || "completed"}
        </span>
      </div>

      <div className="space-y-5 p-5">
        {command.transcript && (
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
              Original command
            </p>
            <p className="mt-1 font-medium text-gray-800">
              {command.transcript}
            </p>
          </div>
        )}

        {failed && (
          <div className="rounded-xl border border-red-100 bg-red-50 p-4 text-sm text-red-700">
            <div className="flex items-center gap-2 font-semibold">
              <AlertCircle size={17} />
              Execution error
            </div>
            <p className="mt-2">
              {command.error ??
                command.failureReason ??
                command.executionError ??
                "The server reported that this command failed."}
            </p>
          </div>
        )}

        {command.executionResult && (
          <>
            <div className="flex flex-wrap gap-3">
              <div className="rounded-xl bg-gray-50 px-4 py-3">
                <p className="text-xs text-gray-500">Actions executed</p>
                <p className="mt-1 text-xl font-bold text-gray-900">
                  {command.executionResult.executedCount ??
                    entries.length}
                </p>
              </div>
            </div>

            {entries.length > 0 ? (
              <div className="space-y-4">
                {entries.map((entry: any, index: number) => (
                  <div
                    key={`${entry.type ?? "action"}-${index}`}
                    className="rounded-xl border border-gray-200 p-4"
                  >
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <CheckCircle
                          size={17}
                          className="text-emerald-600"
                        />
                        <h3 className="font-bold text-gray-900">
                          {resultLabel(entry.type ?? "Executed action")}
                        </h3>
                      </div>

                      <span className="rounded-full bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-700">
                        Completed
                      </span>
                    </div>

                    <ExecutionData
                      value={entry.result ?? entry.data ?? entry}
                      actionType={String(entry.type ?? "")}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <ExecutionData
                value={command.executionResult}
                actionType=""
              />
            )}
          </>
        )}

        {command.englishText && (
          <details className="rounded-xl border border-gray-100 p-4">
            <summary className="cursor-pointer text-sm font-semibold text-gray-600">
              View interpreted command
            </summary>
            <p className="mt-3 text-sm text-gray-600">
              {command.englishText}
            </p>
          </details>
        )}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Workspace                                                                  */
/* -------------------------------------------------------------------------- */

export default function WorkspacePage({ kind }: { kind: Kind }) {
  const page = config[kind];
  const Icon = page.icon;

  const [records, setRecords] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [customerInvoices, setCustomerInvoices] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [pendingCommand, setPendingCommand] = useState<any>(null);
  const [selectedCustomerId, setSelectedCustomerId] = useState("");

  // Stores the actual response from the confirmation endpoint.
  const [latestExecution, setLatestExecution] = useState<any>(null);

  // Audio recording and upload state.
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [audioPreview, setAudioPreview] = useState("");
  const [recording, setRecording] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [form, setForm] = useState({
    name: "",
    phone: "",
    notes: "",
    customerId: "",
    customerName: "",
    customerPhone: "",
    itemName: "",
    quantity: "1",
    unitPrice: "0",
    unit: "pcs",
    threshold: "5",
    amount: "",
    invoiceId: "",
    method: "cash",
    message: "",
    transcript: "",
    language: "urd",
    discount: "0",
  });

  const update = (key: string, value: string) => {
    setForm((old) => ({ ...old, [key]: value }));
  };

  useEffect(() => {
    if (!audioFile) {
      setAudioPreview("");
      return;
    }

    const url = URL.createObjectURL(audioFile);
    setAudioPreview(url);

    return () => URL.revokeObjectURL(url);
  }, [audioFile]);

  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current?.state === "recording") {
        mediaRecorderRef.current.stop();
      }

      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  const getInvoiceId = (invoice: any) =>
    String(invoice.id ?? invoice._id ?? invoice.invoiceId ?? "");

  const getBalance = (invoice: any) => {
    const balance = Number(invoice.balanceDue);
    return Number.isFinite(balance) ? balance : 0;
  };

  const totalOutstanding = customerInvoices.reduce(
    (sum, invoice) => sum + getBalance(invoice),
    0
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");

    try {
      if (kind === "voice") {
        const result: any = await api("/api/voice/commands?limit=50");
        setRecords(result.commands ?? []);
      } else {
        if (
          kind === "invoices" ||
          kind === "reminders" ||
          kind === "payments"
        ) {
          const customerResult: any = await api("/api/customers");
          setCustomers(customerResult.customers ?? []);
        }

        const query =
          (kind === "customers" || kind === "inventory") && search.trim()
            ? `?search=${encodeURIComponent(search)}`
            : "";

        const result: any = await api(`${page.endpoint}${query}`);

        const items =
          kind === "customers" ? result.customers :
          kind === "invoices" ? result.invoices :
          kind === "payments" ? result.payments :
          kind === "inventory" ? result.items :
          result.reminders;

        setRecords(Array.isArray(items) ? items : []);
      }
    } catch (err: any) {
      setError(err.message || "Could not load records.");
    } finally {
      setLoading(false);
    }
  }, [kind, page.endpoint, search]);

  useEffect(() => {
    load();
  }, [load]);

  function acceptAudioFile(file: File | undefined) {
    if (!file) return;

    const allowedTypes = [
      "audio/webm",
      "audio/ogg",
      "audio/wav",
      "audio/mpeg",
      "audio/mp4",
    ];

    const mime = file.type.split(";")[0].trim().toLowerCase();

    if (!allowedTypes.includes(mime)) {
      setError(
        "Unsupported audio format. Please use WebM, OGG, WAV, MP3 or M4A."
      );
      return;
    }

    if (file.size > MAX_AUDIO_SIZE) {
      setError("Audio file is too large. Maximum size is 5 MB.");
      return;
    }

    if (file.size === 0) {
      setError("The selected audio file is empty.");
      return;
    }

    setError("");
    setSuccess("");
    setAudioFile(file);
  }

  async function startRecording() {
    setError("");
    setSuccess("");

    if (!navigator.mediaDevices?.getUserMedia) {
      setError(
        "Microphone recording is unavailable. Use HTTPS or localhost and a supported browser."
      );
      return;
    }

    if (typeof MediaRecorder === "undefined") {
      setError("Your browser does not support audio recording.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });

      mediaStreamRef.current = stream;
      audioChunksRef.current = [];

      const supportedTypes = [
        "audio/webm",
        "audio/ogg",
        "audio/mp4",
      ];

      const mimeType = supportedTypes.find((type) =>
        MediaRecorder.isTypeSupported(type)
      );

      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      recorder.onerror = () => {
        setError("An error occurred while recording audio.");
        setRecording(false);
        stream.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
      };

      recorder.onstop = () => {
        const actualMime = recorder.mimeType || "audio/webm";

        const blob = new Blob(audioChunksRef.current, {
          type: actualMime,
        });

        const extension =
          actualMime.includes("ogg") ? "ogg" :
          actualMime.includes("mp4") ? "m4a" :
          actualMime.includes("wav") ? "wav" :
          "webm";

        const file = new File(
          [blob],
          `bolkhata-recording-${Date.now()}.${extension}`,
          { type: actualMime }
        );

        stream.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;

        setRecording(false);

        if (file.size > MAX_AUDIO_SIZE) {
          setAudioFile(null);
          setError(
            "Recording exceeds the 5 MB limit. Please record a shorter command."
          );
          return;
        }

        if (file.size === 0) {
          setError("No audio was recorded. Please try again.");
          return;
        }

        setAudioFile(file);
        setSuccess("Recording ready. Listen to it before submitting.");
      };

      recorder.start();
      setRecording(true);
      setAudioFile(null);
      setSuccess("Recording started. Speak your command clearly.");
    } catch (err: any) {
      setRecording(false);

      if (err.name === "NotAllowedError") {
        setError(
          "Microphone permission denied. Allow microphone access in your browser."
        );
      } else if (err.name === "NotFoundError") {
        setError("No microphone was found on this device.");
      } else {
        setError(err.message || "Could not start microphone recording.");
      }

      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
  }

  function stopRecording() {
    const recorder = mediaRecorderRef.current;

    if (recorder && recorder.state === "recording") {
      recorder.stop();
    }
  }

  function removeAudio() {
    setAudioFile(null);
    setError("");
    setSuccess("");

    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  async function handlePaymentCustomerChange(customerId: string) {
    setCustomerInvoices([]);

    setForm((old) => ({
      ...old,
      customerId,
      invoiceId: "",
      amount: "",
    }));

    if (!customerId) return;

    setError("");
    setSuccess("");

    try {
      const result: any = await api(
        `/api/invoices?customerId=${encodeURIComponent(customerId)}&limit=200`
      );

      const openInvoices = (result.invoices ?? []).filter(
        (invoice: any) => getBalance(invoice) > 0
      );

      setCustomerInvoices(openInvoices);

      if (openInvoices.length === 1) {
        const invoice = openInvoices[0];

        setForm((old) => ({
          ...old,
          customerId,
          invoiceId: getInvoiceId(invoice),
          amount: String(getBalance(invoice)),
        }));
      }
    } catch (err: any) {
      setError(err.message || "Could not load this customer's bills.");
    }
  }

  function handlePaymentInvoiceChange(invoiceId: string) {
    const invoice = customerInvoices.find(
      (item) => getInvoiceId(item) === invoiceId
    );

    setForm((old) => ({
      ...old,
      invoiceId,
      amount: invoice ? String(getBalance(invoice)) : "",
    }));
  }

  const selectedInvoice = customerInvoices.find(
    (invoice) => getInvoiceId(invoice) === form.invoiceId
  );

  async function recordSinglePayment(invoice: any, amount: number) {
    await api("/api/payments", {
      method: "POST",
      body: JSON.stringify({
        customerId: form.customerId,
        invoiceId: getInvoiceId(invoice),
        amount,
        method: form.method,
      }),
    });
  }

  async function markAllDuesPaid() {
    if (!form.customerId) {
      setError("Please select a customer first.");
      return;
    }

    if (customerInvoices.length === 0 || totalOutstanding <= 0) {
      setError("This customer has no outstanding dues.");
      return;
    }

    const customer = customers.find(
      (item) => String(item.id ?? item._id) === form.customerId
    );

    const customerName = customer?.name ?? "Selected customer";

    const confirmed = window.confirm(
      `Mark ALL outstanding dues as paid?\n\n` +
      `Customer: ${customerName}\n` +
      `Outstanding invoices: ${customerInvoices.length}\n` +
      `Total dues: ${money(totalOutstanding)}\n` +
      `Payment method: ${form.method}\n\n` +
      `A real payment record will be created for each outstanding invoice.`
    );

    if (!confirmed) return;

    setSaving(true);
    setError("");
    setSuccess("");

    const customerId = form.customerId;
    let paidCount = 0;
    let paidAmount = 0;

    try {
      for (const invoice of customerInvoices) {
        const remaining = getBalance(invoice);

        if (remaining <= 0) continue;

        await recordSinglePayment(invoice, remaining);

        paidCount++;
        paidAmount += remaining;
      }

      setSuccess(
        `Successfully settled ${paidCount} invoice(s). ` +
        `Total payment received: ${money(paidAmount)}.`
      );

      await load();
      await handlePaymentCustomerChange(customerId);
    } catch (err: any) {
      setError(
        `${paidCount} invoice(s) were successfully settled for ` +
        `${money(paidAmount)}, but another payment failed. ` +
        `Please refresh and check the remaining invoices. ` +
        (err.message || "")
      );

      await load();
      await handlePaymentCustomerChange(customerId);
    } finally {
      setSaving(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();

    if (kind === "payments") {
      if (!form.customerId) {
        setError("Please select a customer.");
        return;
      }

      if (!selectedInvoice) {
        setError("Please select an outstanding bill.");
        return;
      }

      const amount = Number(form.amount);
      const remainingBalance = getBalance(selectedInvoice);

      if (!Number.isFinite(amount) || amount <= 0) {
        setError("Please enter a valid payment amount.");
        return;
      }

      if (amount > remainingBalance) {
        setError(`Payment cannot exceed ${money(remainingBalance)}.`);
        return;
      }

      setSaving(true);
      setError("");
      setSuccess("");

      const customerId = form.customerId;

      try {
        await recordSinglePayment(selectedInvoice, amount);

        setSuccess(`${money(amount)} payment recorded successfully.`);

        await load();
        await handlePaymentCustomerChange(customerId);
      } catch (err: any) {
        setError(err.message || "Could not record payment.");
      } finally {
        setSaving(false);
      }

      return;
    }

    setSaving(true);
    setError("");
    setSuccess("");

    try {
      let endpoint = page.endpoint;
      let body: any = {};

      if (kind === "customers") {
        body = {
          name: form.name,
          phone: form.phone,
          ...(form.notes ? { notes: form.notes } : {}),
        };
      }

      if (kind === "invoices") {
        body = {
          customerId: form.customerId,
          customerName: form.customerName,
          customerPhone: form.customerPhone,
          items: [
            {
              name: form.itemName,
              quantity: Number(form.quantity),
              unitPrice: Number(form.unitPrice),
            },
          ],
          ...(Number(form.discount) > 0
            ? { discount: Number(form.discount) }
            : {}),
        };
      }

      if (kind === "inventory") {
        endpoint += "/upsert";
        body = {
          itemName: form.itemName,
          quantityDelta: Number(form.quantity),
          unitPrice: Number(form.unitPrice),
          unit: form.unit,
          lowStockThreshold: Number(form.threshold),
        };
      }

      if (kind === "reminders") {
        body = {
          customerId: form.customerId,
          message: form.message,
          ...(form.amount !== "" ? { amount: Number(form.amount) } : {}),
        };
      }

      let result: any;

      if (kind === "voice") {
        setLatestExecution(null);

        if (audioFile) {
          const token = getToken();

          const audioForm = new FormData();
          audioForm.append("audio", audioFile);
          audioForm.append("language", form.language);

          const API_URL =
            process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

          const response = await fetch(`${API_URL}/api/voice/upload`, {
            method: "POST",
            headers: token
              ? { Authorization: `Bearer ${token}` }
              : {},
            body: audioForm,
            cache: "no-store",
          });

          result = await response.json().catch(() => ({}));

          if (!response.ok) {
            throw new Error(
              result.error ||
              result.message ||
              `Audio upload failed (${response.status})`
            );
          }
        } else if (form.transcript.trim()) {
          result = await api("/api/voice/mock", {
            method: "POST",
            body: JSON.stringify({
              transcript: form.transcript,
              language: form.language,
            }),
          });
        } else {
          throw new Error(
            "Please record audio, upload a recording, or type a command."
          );
        }

        const command = result.command ?? result.pendingCommand ?? result;
        setPendingCommand(command);

        const commandStatus = String(command.status ?? "").toLowerCase();

        if (commandStatus === "executed") {
          setLatestExecution(command);
          setPendingCommand(null);
          setSuccess("Command executed successfully. Results are shown below.");
        } else if (commandStatus === "failed") {
          setLatestExecution(command);
          setPendingCommand(null);
          setError("The command was processed but its execution failed.");
        } else {
          setSuccess(
            audioFile
              ? commandStatus === "listening"
                ? "Audio uploaded and queued for transcription."
                : "Audio processed. Review the interpreted command below."
              : "Command interpreted. Review it and confirm execution."
          );
        }

        setAudioFile(null);

        if (fileInputRef.current) {
          fileInputRef.current.value = "";
        }
      } else {
        result = await api(endpoint, {
          method: "POST",
          body: JSON.stringify(body),
        });

        setSuccess("Successfully saved.");
        setShowForm(false);
      }

      setForm((old) => ({
        ...old,
        name: "",
        phone: "",
        notes: "",
        customerId: "",
        customerName: "",
        customerPhone: "",
        itemName: "",
        quantity: "1",
        unitPrice: "0",
        amount: "",
        invoiceId: "",
        message: "",
        transcript: "",
        discount: "0",
      }));

      await load();
    } catch (err: any) {
      setError(err.message || "Operation failed.");
    } finally {
      setSaving(false);
    }
  }

  async function confirmCommand(command: any) {
    const id = command.commandId;

    if (!id) {
      setError("The server did not return a command ID.");
      return;
    }

    setSaving(true);
    setError("");
    setSuccess("");
    setLatestExecution(null);

    try {
      // IMPORTANT: retain the confirmation response.
      const response: any = await api(
        `/api/voice/commands/${encodeURIComponent(id)}/confirm`,
        {
          method: "POST",
          body: JSON.stringify(
            selectedCustomerId ? { selectedCustomerId } : {}
          ),
        }
      );

      const executedCommand = response.command ?? response;
      const executionStatus = String(
        executedCommand.status ?? ""
      ).toLowerCase();

      if (executedCommand.executionResult || executionStatus === "executed" ||
          executionStatus === "failed") {
        setLatestExecution(executedCommand);
      }

      if (executionStatus === "executed") {
        setSuccess("Command executed successfully. See the actual results below.");
        setPendingCommand(null);
        setSelectedCustomerId("");
      } else if (executionStatus === "failed") {
        setError(
          executedCommand.error ??
          executedCommand.failureReason ??
          "The command failed during execution. See the result details below."
        );
        setPendingCommand(null);
        setSelectedCustomerId("");
      } else {
        // Keep the command visible if it is still processing or awaiting work.
        setPendingCommand(executedCommand);
        setSuccess(
          `Confirmation received. Current command status: ${executionStatus || "processing"}.`
        );
      }

      await load();
    } catch (err: any) {
      setError(err.message || "Could not execute command.");
    } finally {
      setSaving(false);
    }
  }

  async function cancelCommand(command: any) {
    if (!command.commandId) return;

    setSaving(true);
    setError("");

    try {
      await api(
        `/api/voice/commands/${encodeURIComponent(command.commandId)}/cancel`,
        { method: "POST" }
      );

      setPendingCommand(null);
      setSelectedCustomerId("");
      setSuccess("Command cancelled.");
      await load();
    } catch (err: any) {
      setError(err.message || "Could not cancel command.");
    } finally {
      setSaving(false);
    }
  }

  const title = (item: any) =>
    item.name ??
    item.customerName ??
    item.itemName ??
    item.invoiceNumber ??
    item.message ??
    item.transcript ??
    item.commandId ??
    "Record";

  const status = (item: any) =>
    String(item.status ?? "—").replaceAll("_", " ");

  return (
    <AppShell>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="rounded-2xl bg-emerald-50 p-3 text-emerald-700">
            <Icon size={25} />
          </div>
          <div>
            <h1 className="text-2xl font-bold">{page.title}</h1>
            <p className="mt-1 text-sm text-gray-500">{page.subtitle}</p>
          </div>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={load}
            className="rounded-xl border border-gray-200 bg-white p-3 hover:bg-gray-50"
            title="Refresh"
          >
            <RefreshCw size={18} />
          </button>

          {kind !== "voice" && (
            <button
              type="button"
              onClick={() => setShowForm(!showForm)}
              className={buttonClass}
            >
              <Plus size={18} />
              Add {kind === "customers" ? "Customer" :
                kind === "invoices" ? "Invoice" :
                kind === "payments" ? "Payment" :
                kind === "inventory" ? "Stock" : "Reminder"}
            </button>
          )}

          {kind === "voice" && (
            <button
              type="button"
              onClick={() => {
                setShowForm(!showForm);
                setError("");
                setSuccess("");
              }}
              className={buttonClass}
            >
              <Mic size={18} /> New command
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-5 flex items-start gap-2 rounded-xl border border-red-100 bg-red-50 p-4 text-sm text-red-700">
          <AlertCircle size={18} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {success && (
        <div className="mb-5 flex items-start gap-2 rounded-xl border border-emerald-100 bg-emerald-50 p-4 text-sm text-emerald-700">
          <CheckCircle size={18} className="mt-0.5 shrink-0" />
          <span>{success}</span>
        </div>
      )}

      {/* Latest voice execution result */}
      {kind === "voice" && latestExecution && (
        <VoiceExecutionResults command={latestExecution} />
      )}

      {showForm && (
        <form
          onSubmit={submit}
          className="mb-7 space-y-5 rounded-2xl border border-gray-100 bg-white p-6 shadow-sm"
        >
          <div className="flex items-center justify-between">
            <h2 className="font-bold">
              {kind === "voice"
                ? "Voice command"
                : `New ${page.title.slice(0, -1)}`}
            </h2>
            <button
              type="button"
              onClick={() => {
                setShowForm(false);
                if (recording) stopRecording();
              }}
              className="text-sm text-gray-400 hover:text-gray-800"
            >
              Close
            </button>
          </div>

          {kind === "customers" && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Customer name" value={form.name} onChange={(v) => update("name", v)} placeholder="Customer name" />
              <Field label="Phone number" value={form.phone} onChange={(v) => update("phone", v)} placeholder="03XXXXXXXXX" />
              <div className="sm:col-span-2">
                <Field label="Notes (optional)" required={false} value={form.notes} onChange={(v) => update("notes", v)} placeholder="Additional information" />
              </div>
            </div>
          )}

          {kind === "invoices" && (
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectField
                label="Select customer"
                value={form.customerId}
                onChange={(id) => {
                  const customer = customers.find(
                    (item) => String(item.id ?? item._id) === id
                  );

                  setForm((old) => ({
                    ...old,
                    customerId: id,
                    customerName: customer?.name ?? "",
                    customerPhone: customer?.phone ?? "",
                  }));
                }}
                options={[
                  { value: "", label: "Choose a customer" },
                  ...customers.map((customer) => ({
                    value: String(customer.id ?? customer._id),
                    label: `${customer.name} (${customer.phone})`,
                  })),
                ]}
              />

              <div className="rounded-xl border border-gray-100 bg-gray-50 p-3">
                <p className="text-xs font-semibold text-gray-500">Selected customer</p>
                <p className="mt-1 font-semibold text-gray-800">
                  {form.customerName || "No customer selected"}
                </p>
                <p className="mt-1 text-sm text-gray-500">
                  {form.customerPhone || "Customer phone will appear here"}
                </p>
              </div>

              <Field label="Item name" value={form.itemName} onChange={(v) => update("itemName", v)} placeholder="e.g. Sugar, Flour, Rice" />
              <Field label="Quantity" type="number" value={form.quantity} onChange={(v) => update("quantity", v)} />
              <Field label="Unit price (Rs.)" type="number" value={form.unitPrice} onChange={(v) => update("unitPrice", v)} />
              <Field label="Discount (Rs.)" type="number" value={form.discount} onChange={(v) => update("discount", v)} required={false} />

              {customers.length === 0 && (
                <p className="text-sm text-amber-700 sm:col-span-2">
                  No customers found. Add a customer before creating an invoice.
                </p>
              )}
            </div>
          )}

          {kind === "payments" && (
            <div className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <SelectField
                  label="Select customer"
                  value={form.customerId}
                  onChange={handlePaymentCustomerChange}
                  options={[
                    { value: "", label: "Choose a customer" },
                    ...customers.map((customer) => ({
                      value: String(customer.id ?? customer._id),
                      label: `${customer.name} (${customer.phone})`,
                    })),
                  ]}
                />

                <div className="rounded-xl border border-gray-100 bg-gray-50 p-4">
                  <p className="text-xs font-semibold text-gray-500">
                    Outstanding invoices
                  </p>
                  <p className="mt-1 text-xl font-bold text-gray-800">
                    {customerInvoices.length}
                  </p>
                  <p className="text-xs text-gray-500">
                    Unpaid or partially paid bills
                  </p>
                </div>
              </div>

              {form.customerId && (
                <>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
                      <p className="text-xs font-semibold text-amber-800">
                        TOTAL OUTSTANDING DUES
                      </p>
                      <p className="mt-2 text-2xl font-bold text-amber-900">
                        {money(totalOutstanding)}
                      </p>
                      <p className="mt-1 text-xs text-amber-700">
                        Across {customerInvoices.length} outstanding invoice(s)
                      </p>
                    </div>

                    <SelectField
                      label="How did the customer pay?"
                      value={form.method}
                      onChange={(v) => update("method", v)}
                      options={[
                        { value: "cash", label: "Cash" },
                        { value: "bank", label: "Bank transfer" },
                        { value: "jazzcash", label: "JazzCash" },
                        { value: "easypaisa", label: "Easypaisa" },
                      ]}
                    />
                  </div>

                  {customerInvoices.length > 0 && (
                    <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5">
                      <div className="flex flex-wrap items-center justify-between gap-4">
                        <div>
                          <h3 className="font-bold text-emerald-900">
                            Settle all customer dues
                          </h3>
                          <p className="mt-1 text-sm text-emerald-800">
                            Record full payment for every outstanding invoice.
                          </p>
                        </div>

                        <button
                          type="button"
                          disabled={saving || totalOutstanding <= 0}
                          onClick={markAllDuesPaid}
                          className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-700 px-5 py-3 text-sm font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <CheckCircle size={18} />
                          {saving ? "Processing..." : "Mark All Dues as Paid"}
                        </button>
                      </div>

                      <p className="mt-3 text-xs text-emerald-800">
                        This records {money(totalOutstanding)} as received using the selected payment method.
                      </p>
                    </div>
                  )}
                </>
              )}

              {form.customerId && customerInvoices.length === 0 && (
                <div className="rounded-xl border border-emerald-100 bg-emerald-50 p-4 text-sm text-emerald-800">
                  This customer has no outstanding bills. All their invoices may already be paid.
                </div>
              )}

              {customerInvoices.length > 1 && (
                <SelectField
                  label="Choose an individual bill"
                  value={form.invoiceId}
                  onChange={handlePaymentInvoiceChange}
                  options={[
                    { value: "", label: "Select an outstanding bill" },
                    ...customerInvoices.map((invoice) => ({
                      value: getInvoiceId(invoice),
                      label: `${invoice.invoiceNumber ?? "Invoice"} — Due ${money(getBalance(invoice))}`,
                    })),
                  ]}
                />
              )}

              {selectedInvoice && (
                <div className="rounded-2xl border border-gray-200 bg-white p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-gray-500">
                        Individual bill payment
                      </p>
                      <h3 className="mt-1 text-lg font-bold text-gray-900">
                        {selectedInvoice.invoiceNumber ?? "Invoice"}
                      </h3>
                    </div>
                    <span className="rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold capitalize text-amber-700">
                      {String(selectedInvoice.status ?? "").replaceAll("_", " ")}
                    </span>
                  </div>

                  <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3">
                    <div>
                      <p className="text-xs text-gray-500">Bill total</p>
                      <p className="mt-1 font-bold">{money(selectedInvoice.total)}</p>
                    </div>
                    <div>
                      <p className="text-xs text-gray-500">Already paid</p>
                      <p className="mt-1 font-bold">{money(selectedInvoice.paidAmount)}</p>
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <p className="text-xs text-gray-500">Remaining balance</p>
                      <p className="mt-1 text-lg font-bold text-emerald-700">
                        {money(getBalance(selectedInvoice))}
                      </p>
                    </div>
                  </div>

                  <div className="mt-5 grid gap-4 sm:grid-cols-2">
                    <Field
                      label="Payment amount (Rs.)"
                      type="number"
                      value={form.amount}
                      onChange={(v) => update("amount", v)}
                      placeholder="Enter amount received"
                    />

                    <div className="flex items-end">
                      <button
                        type="submit"
                        disabled={saving}
                        className={`${buttonClass} w-full`}
                      >
                        <Wallet size={17} />
                        {saving ? "Processing..." : "Record Payment"}
                      </button>
                    </div>
                  </div>

                  <p className="mt-3 text-xs text-gray-500">
                    You can enter a partial amount here. To settle every bill, use Mark All Dues as Paid above.
                  </p>
                </div>
              )}

              {!form.customerId && (
                <p className="text-sm text-gray-500">
                  Select a customer to see their outstanding bills and total dues.
                </p>
              )}

              {form.customerId && customerInvoices.length > 1 && !selectedInvoice && (
                <p className="text-sm text-gray-500">
                  You can settle all dues above or select an individual bill for a partial payment.
                </p>
              )}
            </div>
          )}

          {kind === "inventory" && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Item name" value={form.itemName} onChange={(v) => update("itemName", v)} />
              <Field label="Quantity change (+ add / - remove)" type="number" value={form.quantity} onChange={(v) => update("quantity", v)} />
              <Field label="Unit price (Rs.)" type="number" value={form.unitPrice} onChange={(v) => update("unitPrice", v)} />
              <Field label="Unit" value={form.unit} onChange={(v) => update("unit", v)} />
              <Field label="Low stock threshold" type="number" value={form.threshold} onChange={(v) => update("threshold", v)} />
            </div>
          )}

          {kind === "reminders" && (
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectField
                label="Select customer"
                value={form.customerId}
                onChange={(id) => update("customerId", id)}
                options={[
                  { value: "", label: "Choose a customer" },
                  ...customers.map((customer) => ({
                    value: String(customer.id ?? customer._id),
                    label: `${customer.name} (${customer.phone})`,
                  })),
                ]}
              />
              <Field label="Amount due (optional)" type="number" value={form.amount} onChange={(v) => update("amount", v)} required={false} />
              <div className="sm:col-span-2">
                <label className="block space-y-2">
                  <span className="text-sm font-semibold text-gray-700">Reminder message</span>
                  <textarea required maxLength={500} value={form.message} onChange={(e) => update("message", e.target.value)} className={`${inputClass} min-h-28`} placeholder="Write your reminder..." />
                </label>
              </div>
            </div>
          )}

          {kind === "voice" && (
            <div className="space-y-6">
              <SelectField
                label="Command language"
                value={form.language}
                onChange={(v) => update("language", v)}
                options={[
                  { value: "urd", label: "Urdu" },
                  { value: "pan", label: "Punjabi" },
                  { value: "pbt", label: "Pashto" },
                  { value: "snd", label: "Sindhi" },
                  { value: "skr", label: "Saraiki" },
                  { value: "bal", label: "Balochi" },
                ]}
              />

              <div className="rounded-2xl border border-emerald-100 bg-emerald-50/50 p-5">
                <div className="flex items-center gap-2">
                  <Mic className="text-emerald-700" size={20} />
                  <h3 className="font-bold text-gray-900">
                    Record using your microphone
                  </h3>
                </div>

                <p className="mt-2 text-sm text-gray-600">
                  Speak naturally in your selected language. Your recording will be sent to the voice interpreter.
                </p>

                <div className="mt-5 flex flex-wrap gap-3">
                  {!recording ? (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={startRecording}
                      className={buttonClass}
                    >
                      <Mic size={18} />
                      Start recording
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={stopRecording}
                      className="inline-flex items-center gap-2 rounded-xl bg-red-600 px-5 py-3 text-sm font-semibold text-white hover:bg-red-700"
                    >
                      <Square size={17} />
                      Stop recording
                    </button>
                  )}

                  {recording && (
                    <span className="inline-flex items-center gap-2 rounded-xl bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
                      <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-600" />
                      Recording...
                    </span>
                  )}
                </div>
              </div>

              <div className="rounded-2xl border border-gray-200 bg-white p-5">
                <div className="flex items-center gap-2">
                  <Upload className="text-gray-600" size={20} />
                  <h3 className="font-bold text-gray-900">
                    Upload an audio recording
                  </h3>
                </div>

                <p className="mt-2 text-sm text-gray-500">
                  Choose an existing voice recording from your device.
                </p>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept={AUDIO_ACCEPT}
                  disabled={saving || recording}
                  onChange={(e) => acceptAudioFile(e.target.files?.[0])}
                  className="mt-4 block w-full cursor-pointer text-sm text-gray-600 file:mr-4 file:rounded-xl file:border-0 file:bg-emerald-50 file:px-4 file:py-3 file:font-semibold file:text-emerald-700 hover:file:bg-emerald-100"
                />

                <p className="mt-2 text-xs text-gray-400">
                  Supported: WebM, OGG, WAV, MP3 and M4A. Maximum size: 5 MB.
                </p>
              </div>

              {audioFile && (
                <div className="rounded-2xl border border-emerald-200 bg-white p-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <AudioLines className="text-emerald-700" size={21} />
                      <div>
                        <p className="font-semibold text-gray-900">
                          Audio ready
                        </p>
                        <p className="max-w-[220px] truncate text-xs text-gray-500">
                          {audioFile.name}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={removeAudio}
                      disabled={saving}
                      className="inline-flex items-center gap-1 rounded-lg px-3 py-2 text-sm font-semibold text-red-600 hover:bg-red-50"
                    >
                      <Trash2 size={16} />
                      Remove
                    </button>
                  </div>

                  {audioPreview && (
                    <audio
                      controls
                      src={audioPreview}
                      className="mt-4 w-full"
                    />
                  )}

                  <p className="mt-2 text-xs text-gray-500">
                    Size: {(audioFile.size / (1024 * 1024)).toFixed(2)} MB
                  </p>
                </div>
              )}

              <div className="relative flex items-center">
                <div className="flex-grow border-t border-gray-200" />
                <span className="mx-4 text-xs font-semibold uppercase text-gray-400">
                  Or type your command
                </span>
                <div className="flex-grow border-t border-gray-200" />
              </div>

              <label className="block space-y-2">
                <span className="text-sm font-semibold text-gray-700">
                  Text command (optional)
                </span>
                <textarea
                  maxLength={1000}
                  value={form.transcript}
                  onChange={(e) => update("transcript", e.target.value)}
                  className={`${inputClass} min-h-28`}
                  placeholder="Type your command in Urdu, Punjabi, Pashto, Sindhi, Saraiki or Balochi..."
                />
              </label>

              <p className="text-xs text-gray-400">
                Submit either an audio recording or a typed command. Audio is uploaded for transcription; typed text uses the existing interpreter.
              </p>
            </div>
          )}

          {kind !== "payments" && (
            <button
              disabled={
                saving ||
                (kind === "voice" && recording) ||
                (kind === "voice" && !audioFile && !form.transcript.trim())
              }
              className={buttonClass}
            >
              {saving
                ? "Processing..."
                : kind === "voice"
                  ? audioFile
                    ? "Upload and interpret audio"
                    : "Interpret text command"
                  : "Save"}
            </button>
          )}
        </form>
      )}

      {/* Pending command confirmation */}
      {kind === "voice" && pendingCommand && (
        <section className="mb-7 rounded-2xl border border-amber-200 bg-amber-50 p-6">
          <div className="flex items-center gap-2">
            <AlertCircle size={20} className="text-amber-700" />
            <h2 className="font-bold text-amber-900">
              Review command before execution
            </h2>
          </div>

          <p className="mt-4 text-sm text-gray-600">Original command</p>
          <p className="mt-1 font-semibold">
            {pendingCommand.transcript || "Waiting for transcription..."}
          </p>

          {pendingCommand.englishText && (
            <>
              <p className="mt-4 text-sm text-gray-600">Interpretation</p>
              <p className="mt-1 font-medium">
                {pendingCommand.englishText}
              </p>
            </>
          )}

          {pendingCommand.didYouMean && (
            <p className="mt-3 text-sm">
              Did you mean: {pendingCommand.didYouMean}
            </p>
          )}

          {pendingCommand.disambiguationCandidates?.length > 0 && (
            <div className="mt-4">
              <SelectField
                label="Select customer"
                value={selectedCustomerId}
                onChange={setSelectedCustomerId}
                options={[
                  { value: "", label: "Choose a customer" },
                  ...pendingCommand.disambiguationCandidates.map((c: any) => ({
                    value: c.customerId,
                    label: `${c.name}${c.phone ? ` (${c.phone})` : ""}`,
                  })),
                ]}
              />
            </div>
          )}

          <p className="mt-3 text-xs capitalize text-gray-500">
            Status: {status(pendingCommand)}
          </p>

          {pendingCommand.commandId && (
            <div className="mt-5 flex flex-wrap gap-3">
              <button
                type="button"
                disabled={
                  saving ||
                  (pendingCommand.disambiguationCandidates?.length > 0 &&
                    !selectedCustomerId)
                }
                onClick={() => confirmCommand(pendingCommand)}
                className={buttonClass}
              >
                <CheckCircle size={17} />
                {saving ? "Executing..." : "Confirm and execute"}
              </button>

              <button
                type="button"
                disabled={saving}
                onClick={() => cancelCommand(pendingCommand)}
                className="inline-flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-5 py-3 text-sm font-semibold text-red-600"
              >
                <XCircle size={17} />
                Cancel
              </button>
            </div>
          )}
        </section>
      )}

      {/* Voice command history */}
      {kind === "voice" ? (
        <section className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-bold">Recent voice commands</h2>
              <p className="mt-1 text-xs text-gray-400">
                View previous commands and their execution status.
              </p>
            </div>

            <button
              type="button"
              onClick={load}
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-xs font-semibold text-gray-600 hover:bg-gray-50"
            >
              <RefreshCw size={14} />
              Refresh history
            </button>
          </div>

          {loading ? (
            <p className="text-sm text-gray-400">Loading commands...</p>
          ) : records.length === 0 ? (
            <p className="text-sm text-gray-400">No voice commands yet.</p>
          ) : (
            <div className="space-y-3">
              {records.map((item, i) => {
                const itemStatus = String(item.status ?? "").toLowerCase();

                return (
                  <div
                    key={item.commandId ?? i}
                    className="rounded-xl border border-gray-100 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-semibold text-gray-900">
                          {item.transcript || "Voice command"}
                        </p>
                        <p className="mt-1 text-sm text-gray-500">
                          {item.englishText ?? ""}
                        </p>
                        {item.createdAt && (
                          <p className="mt-2 text-xs text-gray-400">
                            {formatDate(item.createdAt)}
                          </p>
                        )}
                      </div>

                      <span
                        className={`rounded-full px-3 py-1 text-xs font-semibold capitalize ${
                          itemStatus === "executed"
                            ? "bg-emerald-50 text-emerald-700"
                            : itemStatus === "failed"
                              ? "bg-red-50 text-red-700"
                              : "bg-amber-50 text-amber-700"
                        }`}
                      >
                        {status(item)}
                      </span>
                    </div>

                    {item.executionResult && (
                      <details className="mt-4">
                        <summary className="cursor-pointer text-sm font-semibold text-emerald-700">
                          View execution result
                        </summary>
                        <div className="mt-3">
                          <VoiceExecutionResults command={item} />
                        </div>
                      </details>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : (
        <>
          {(kind === "customers" || kind === "inventory") && (
            <div className="mb-5 flex max-w-md items-center gap-2 rounded-xl border border-gray-200 bg-white px-4">
              <Search size={18} className="text-gray-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={`Search ${kind}...`}
                className="w-full py-3 text-sm outline-none"
              />
            </div>
          )}

          <section className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
            <div className="flex items-center justify-between border-b border-gray-100 p-5">
              <h2 className="font-bold">{page.title} list</h2>
              <span className="text-xs text-gray-400">
                {records.length} records
              </span>
            </div>

            {loading ? (
              <p className="p-8 text-sm text-gray-400">Loading records...</p>
            ) : records.length === 0 ? (
              <div className="p-12 text-center">
                <Icon size={32} className="mx-auto text-gray-300" />
                <p className="mt-3 font-semibold text-gray-600">
                  No records found
                </p>
                <p className="mt-1 text-sm text-gray-400">
                  Add your first {kind === "inventory" ? "stock item" : kind.slice(0, -1)} to get started.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-gray-100">
                {records.map((item, index) => (
                  <div
                    key={item.id ?? item._id ?? index}
                    className="flex flex-wrap items-center justify-between gap-4 p-5"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold">{title(item)}</p>
                      <p className="mt-1 text-xs text-gray-400">
                        {kind === "customers" ? item.phone :
                         kind === "invoices" ? `${item.invoiceNumber ?? ""} · ${item.customerPhone ?? ""}` :
                         kind === "payments" ? `${item.invoiceNumber ?? "Payment"} · ${item.method ?? ""}` :
                         kind === "inventory" ? `${item.quantity} ${item.unit ?? ""} · ${money(item.unitPrice)}` :
                         item.customerPhone ?? ""}
                      </p>

                      {kind === "reminders" && (
                        <p className="mt-1 text-sm text-gray-500">
                          {item.message}
                        </p>
                      )}

                      <p className="mt-1 text-xs capitalize text-gray-400">
                        {status(item)}
                      </p>
                    </div>

                    <div className="text-right">
                      {(kind === "invoices" || kind === "payments" || kind === "inventory") && (
                        <p className="font-bold text-gray-800">
                          {money(
                            kind === "invoices" ? item.total :
                            kind === "payments" ? item.amount :
                            item.quantity * item.unitPrice
                          )}
                        </p>
                      )}

                      {kind === "invoices" && (
                        <p className="mt-1 text-xs text-gray-400">
                          Due: {money(item.balanceDue)}
                        </p>
                      )}

                      {kind === "reminders" && item.amount != null && (
                        <p className="font-semibold">{money(item.amount)}</p>
                      )}

                      <p className="mt-1 text-xs text-gray-400">
                        {formatDate(item.createdAt ?? item.updatedAt ?? item.recordedAt)}
                      </p>

                      {kind === "inventory" && item.isLowStock && (
                        <span className="mt-2 inline-block rounded-full bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-700">
                          Low stock
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </AppShell>
  );
}