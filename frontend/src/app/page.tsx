"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, money } from "@/lib/api";
import AppShell from "@/components/app-shell";
import {
  Wallet,
  Clock,
  Package,
  TrendingUp,
  RefreshCw,
  Receipt,
  CreditCard,
} from "lucide-react";

type Summary = {
  todaySales: number;
  pendingDues: number;
  unpaidInvoiceCount: number;
  lowStockCount: number;
  bestCustomerThisMonth: null | {
    customerName: string;
    totalSpent: number;
    invoiceCount: number;
  };
  generatedAt: string;
};

type OutstandingInvoice = {
  id?: string;
  _id?: string;
  invoiceNumber: string;
  customerId?: string;
  customerName: string;
  total: number;
  paidAmount: number;
  balanceDue: number;
  status: string;
  issuedAt?: string;
  createdAt?: string;
};

export default function Dashboard() {
  const router = useRouter();

  const [data, setData] = useState<Summary | null>(null);
  const [invoices, setInvoices] = useState<OutstandingInvoice[]>([]);
  const [error, setError] = useState("");
  const [invoiceError, setInvoiceError] = useState("");
  const [loading, setLoading] = useState(true);
  const [invoiceLoading, setInvoiceLoading] = useState(true);

  async function load() {
    setLoading(true);
    setInvoiceLoading(true);
    setError("");
    setInvoiceError("");

    const [summaryResult, invoiceResult] = await Promise.allSettled([
      api("/api/dashboard/summary"),
      api("/api/invoices?limit=200"),
    ]);

    if (summaryResult.status === "fulfilled") {
      const result: any = summaryResult.value;
      setData(result.data);
    } else {
      setError(
        summaryResult.reason?.message || "Could not load dashboard summary."
      );
    }

    if (invoiceResult.status === "fulfilled") {
      const result: any = invoiceResult.value;
      const allInvoices: OutstandingInvoice[] = result.invoices ?? [];

      const outstanding = allInvoices
        .map((invoice) => ({
          ...invoice,
          balanceDue: Number(
            invoice.balanceDue ??
              (Number(invoice.total) - Number(invoice.paidAmount))
          ),
        }))
        .filter(
          (invoice) =>
            invoice.balanceDue > 0 &&
            ["unpaid", "partly_paid", "partial"].includes(invoice.status)
        )
        .sort(
          (a, b) =>
            new Date(b.issuedAt ?? b.createdAt ?? 0).getTime() -
            new Date(a.issuedAt ?? a.createdAt ?? 0).getTime()
        );

      setInvoices(outstanding);
    } else {
      setInvoiceError(
        invoiceResult.reason?.message ||
          "Could not load outstanding invoices."
      );
    }

    setLoading(false);
    setInvoiceLoading(false);
  }

  useEffect(() => {
    if (!localStorage.getItem("bolkhata_access_token")) {
      router.replace("/login");
      return;
    }

    load();
  }, [router]);

  const cards = [
    {
      title: "Today's Sales",
      value: money(data?.todaySales),
      icon: Wallet,
    },
    {
      title: "Outstanding Dues",
      value: money(data?.pendingDues),
      icon: Clock,
    },
    {
      title: "Unpaid Invoices",
      value: String(data?.unpaidInvoiceCount ?? "—"),
      icon: TrendingUp,
    },
    {
      title: "Low Stock Items",
      value: String(data?.lowStockCount ?? "—"),
      icon: Package,
    },
  ];

  return (
    <AppShell>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Dashboard</h1>
          <p className="mt-1 text-sm text-gray-500">
            Your business overview, powered by live data.
          </p>
        </div>

        <button
          onClick={load}
          disabled={loading || invoiceLoading}
          className="flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw size={16} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="mb-6 rounded-xl border border-red-100 bg-red-50 p-4 text-sm text-red-700">
          {error}
          <p className="mt-1 text-xs">
            Check that the backend is running and that you are signed in as an
            owner.
          </p>
        </div>
      )}

      <div className="mb-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map(({ title, value, icon: Icon }) => (
          <div
            key={title}
            className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"
          >
            <div className="flex items-center justify-between">
              <p className="text-sm text-gray-500">{title}</p>
              <div className="rounded-xl bg-emerald-50 p-2.5 text-emerald-700">
                <Icon size={20} />
              </div>
            </div>
            <h2 className="mt-4 text-2xl font-bold">
              {loading ? "Loading..." : value}
            </h2>
          </div>
        ))}
      </div>

      {/* Outstanding invoices */}
      <section className="mb-8 overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 p-6">
          <div>
            <div className="flex items-center gap-2">
              <Receipt size={19} className="text-emerald-700" />
              <h2 className="font-bold">Remaining Unpaid Invoices</h2>
            </div>
            <p className="mt-1 text-sm text-gray-400">
              Invoices with an outstanding balance
            </p>
          </div>

          <span className="rounded-full bg-amber-50 px-3 py-1 text-sm font-semibold text-amber-700">
            {invoiceLoading ? "Loading..." : `${invoices.length} outstanding`}
          </span>
        </div>

        {invoiceError && (
          <div className="p-6 text-sm text-red-600">{invoiceError}</div>
        )}

        {invoiceLoading ? (
          <div className="p-8 text-center text-sm text-gray-400">
            Loading outstanding invoices...
          </div>
        ) : !invoiceError && invoices.length === 0 ? (
          <div className="p-10 text-center">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-50 text-emerald-700">
              <Receipt size={22} />
            </div>
            <h3 className="font-semibold text-gray-800">
              No remaining unpaid invoices
            </h3>
            <p className="mt-1 text-sm text-gray-400">
              All your invoices are fully paid. New outstanding bills will
              appear here.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[750px] text-left text-sm">
              <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                <tr>
                  <th className="px-6 py-4 font-semibold">Customer</th>
                  <th className="px-6 py-4 font-semibold">Invoice</th>
                  <th className="px-6 py-4 font-semibold">Total</th>
                  <th className="px-6 py-4 font-semibold">Paid</th>
                  <th className="px-6 py-4 font-semibold">Remaining</th>
                  <th className="px-6 py-4 font-semibold">Status</th>
                  <th className="px-6 py-4 text-right font-semibold">
                    Action
                  </th>
                </tr>
              </thead>

              <tbody className="divide-y divide-gray-100">
                {invoices.map((invoice) => (
                  <tr
                    key={invoice.id ?? invoice._id ?? invoice.invoiceNumber}
                    className="transition hover:bg-gray-50"
                  >
                    <td className="px-6 py-4">
                      <p className="font-semibold text-gray-800">
                        {invoice.customerName || "Unknown customer"}
                      </p>
                      <p className="mt-1 text-xs text-gray-400">
                        {invoice.issuedAt || invoice.createdAt
                          ? new Date(
                              invoice.issuedAt ?? invoice.createdAt!
                            ).toLocaleDateString()
                          : "Date unavailable"}
                      </p>
                    </td>

                    <td className="px-6 py-4 font-medium text-gray-700">
                      {invoice.invoiceNumber}
                    </td>

                    <td className="px-6 py-4 text-gray-600">
                      {money(invoice.total)}
                    </td>

                    <td className="px-6 py-4 text-emerald-700">
                      {money(invoice.paidAmount)}
                    </td>

                    <td className="px-6 py-4 font-bold text-red-600">
                      {money(invoice.balanceDue)}
                    </td>

                    <td className="px-6 py-4">
                      <span
                        className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                          invoice.status === "partly_paid"
                            ? "bg-blue-50 text-blue-700"
                            : "bg-amber-50 text-amber-700"
                        }`}
                      >
                        {invoice.status === "partly_paid"
                          ? "Partially paid"
                          : "Unpaid"}
                      </span>
                    </td>

                    <td className="px-6 py-4 text-right">
                      <button
                        onClick={() => router.push("/payments")}
                        className="inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800"
                      >
                        <CreditCard size={14} />
                        Record Payment
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex justify-end border-t border-gray-100 p-4">
          <button
            onClick={() => router.push("/invoices")}
            className="text-sm font-semibold text-emerald-700 hover:text-emerald-900"
          >
            View all invoices →
          </button>
        </div>
      </section>

      <div className="grid gap-6 xl:grid-cols-2">
        <section className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm">
          <h2 className="font-bold">Best Customer This Month</h2>
          <p className="mt-1 text-sm text-gray-400">
            Based on invoice totals
          </p>

          {loading ? (
            <p className="mt-7 text-sm text-gray-400">
              Loading customer data...
            </p>
          ) : data?.bestCustomerThisMonth ? (
            <div className="mt-7">
              <p className="text-xl font-bold">
                {data.bestCustomerThisMonth.customerName}
              </p>
              <p className="mt-2 text-sm text-gray-500">
                {data.bestCustomerThisMonth.invoiceCount} invoices
              </p>
              <p className="mt-3 text-2xl font-bold text-emerald-700">
                {money(data.bestCustomerThisMonth.totalSpent)}
              </p>
            </div>
          ) : (
            <p className="mt-7 text-sm text-gray-400">
              No customer activity yet.
            </p>
          )}
        </section>

        <section className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm">
          <h2 className="font-bold">Quick Actions</h2>
          <p className="mt-1 text-sm text-gray-400">
            Go directly to a workspace section
          </p>

          <div className="mt-6 grid grid-cols-2 gap-3">
            {[
              ["Customers", "/customers"],
              ["New Invoice", "/invoices"],
              ["Record Payment", "/payments"],
              ["Update Stock", "/inventory"],
              ["Send Reminder", "/reminders"],
              ["Voice Assistant", "/voice"],
            ].map(([label, href]) => (
              <button
                key={href}
                onClick={() => router.push(href)}
                className="rounded-xl border border-gray-200 p-4 text-left text-sm font-semibold transition hover:border-emerald-300 hover:bg-emerald-50"
              >
                {label} →
              </button>
            ))}
          </div>
        </section>
      </div>

      {data?.generatedAt && (
        <p className="mt-6 text-xs text-gray-400">
          Last updated: {new Date(data.generatedAt).toLocaleString()}
        </p>
      )}
    </AppShell>
  );
}
