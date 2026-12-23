"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard, Users, FileText, Wallet, Package,
  Bell, Mic, LogOut, Menu, X
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, clearTokens } from "@/lib/api";

const links = [
  { label: "Dashboard", href: "/", icon: LayoutDashboard },
  { label: "Customers", href: "/customers", icon: Users },
  { label: "Invoices", href: "/invoices", icon: FileText },
  { label: "Payments", href: "/payments", icon: Wallet },
  { label: "Inventory", href: "/inventory", icon: Package },
  { label: "Reminders", href: "/reminders", icon: Bell },
  { label: "Voice Assistant", href: "/voice", icon: Mic },
];

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [businessName, setBusinessName] = useState("Business Owner");

  useEffect(() => {
    if (!localStorage.getItem("bolkhata_access_token")) {
      router.replace("/login");
      return;
    }

    api("/api/auth/me")
      .then((data: any) => {
        setBusinessName(data.tenant?.businessName || data.user?.phone || "Business Owner");
      })
      .catch(() => {});
  }, [router]);

  function logout() {
    clearTokens();
    router.replace("/login");
  }

  return (
    <div className="min-h-screen bg-[#f8faf9] text-gray-900 lg:flex">
      {open && (
        <button
          aria-label="Close navigation"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-40 bg-black/30 lg:hidden"
        />
      )}

      <aside className={`fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r border-gray-100 bg-white px-5 py-7 transition-transform lg:static lg:translate-x-0 ${
        open ? "translate-x-0" : "-translate-x-full"
      }`}>
        <div className="mb-10 flex items-center gap-3 px-2">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-600 text-xl font-bold text-white">
            ب
          </div>
          <div>
            <h1 className="text-xl font-bold">BolKhaTa</h1>
            <p className="text-xs text-gray-400">Business management</p>
          </div>
          <button className="ml-auto lg:hidden" onClick={() => setOpen(false)}>
            <X size={20} />
          </button>
        </div>

        <p className="mb-4 px-3 text-xs font-semibold uppercase tracking-wider text-gray-400">
          Workspace
        </p>

        <nav className="flex-1 space-y-1">
          {links.map(({ label, href, icon: Icon }) => {
            const active = pathname === href;
            return (
              <Link
                key={href}
                href={href}
                onClick={() => setOpen(false)}
                className={`flex items-center gap-3 rounded-xl px-3 py-3 text-sm font-medium transition ${
                  active
                    ? "bg-emerald-50 text-emerald-700"
                    : "text-gray-500 hover:bg-gray-50 hover:text-gray-900"
                }`}
              >
                <Icon size={19} />
                {label}
              </Link>
            );
          })}
        </nav>

        <div className="mt-8 border-t border-gray-100 pt-5">
          <div className="mb-4 flex items-center gap-3 rounded-xl bg-gray-50 p-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-100 font-bold text-emerald-700">
              {businessName.charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{businessName}</p>
              <p className="text-xs text-gray-400">Business owner</p>
            </div>
          </div>
          <button onClick={logout} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-sm text-gray-500 hover:bg-red-50 hover:text-red-600">
            <LogOut size={19} /> Sign out
          </button>
        </div>
      </aside>

      <main className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-gray-100 bg-white/90 px-5 py-4 backdrop-blur sm:px-8">
          <button className="rounded-lg border border-gray-200 p-2 lg:hidden" onClick={() => setOpen(true)}>
            <Menu size={20} />
          </button>
          <p className="text-sm font-medium text-gray-500">BolKhaTa Workspace</p>
          <span className="rounded-full bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-700">
            ● Connected
          </span>
        </header>
        <div className="px-5 py-7 sm:px-8 lg:px-10">
          {children}
        </div>
      </main>
    </div>
  );
}
