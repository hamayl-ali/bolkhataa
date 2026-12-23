
"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";

const languages = [
  { code: "urd", name: "Urdu", native: "اردو" },
  { code: "pan", name: "Punjabi", native: "پنجابی" },
  { code: "pbt", name: "Pashto", native: "پښتو" },
  { code: "snd", name: "Sindhi", native: "سنڌي" },
  { code: "skr", name: "Saraiki", native: "سرائیکی" },
  { code: "bal", name: "Balochi", native: "بلوچی" },
];

export default function OnboardingPage() {
  const router = useRouter();
  const [businessName, setBusinessName] = useState("");
  const [language, setLanguage] = useState("urd");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");

    try {
      await api("/api/auth/onboarding", {
        method: "POST",
        body: JSON.stringify({
          businessName,
          language,
        }),
      });

      router.replace("/");
    } catch (err: any) {
      setError(err.message || "Could not complete onboarding.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#f8faf9] px-5 py-10">
      <div className="w-full max-w-lg rounded-3xl border border-gray-100 bg-white p-8 shadow-sm">
        <div className="mb-8 flex items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-600 text-2xl font-bold text-white">
            ب
          </div>
          <div>
            <h1 className="text-2xl font-bold">BolKhaTa</h1>
            <p className="text-sm text-gray-400">Business management</p>
          </div>
        </div>

        <h2 className="text-2xl font-bold">Set up your business</h2>
        <p className="mt-2 text-sm text-gray-500">
          Let's personalize BolKhaTa for your business.
        </p>

        <form onSubmit={handleSubmit} className="mt-8 space-y-6">
          <div>
            <label className="mb-2 block text-sm font-semibold">
              Business name
            </label>
            <input
              required
              minLength={1}
              maxLength={120}
              value={businessName}
              onChange={(e) => setBusinessName(e.target.value)}
              placeholder="e.g. Hamayl General Store"
              className="w-full rounded-xl border border-gray-200 px-4 py-3 outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="mb-3 block text-sm font-semibold">
              Preferred voice language
            </label>

            <div className="grid grid-cols-2 gap-3">
              {languages.map((item) => (
                <button
                  key={item.code}
                  type="button"
                  onClick={() => setLanguage(item.code)}
                  className={`flex items-center justify-between rounded-xl border p-4 text-left transition ${
                    language === item.code
                      ? "border-emerald-500 bg-emerald-50 text-emerald-800"
                      : "border-gray-200 hover:border-emerald-300"
                  }`}
                >
                  <span className="text-sm font-semibold">{item.name}</span>
                  <span className="text-lg">{item.native}</span>
                </button>
              ))}
            </div>
          </div>

          {error && (
            <div className="rounded-xl bg-red-50 p-3 text-sm text-red-600">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !businessName.trim()}
            className="w-full rounded-xl bg-emerald-600 py-3 font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50"
          >
            {loading ? "Setting up..." : "Complete setup →"}
          </button>
        </form>
      </div>
    </main>
  );
}
