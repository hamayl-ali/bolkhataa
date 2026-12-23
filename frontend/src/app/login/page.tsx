"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, saveTokens } from "@/lib/api";

export default function LoginPage() {
  const router = useRouter();
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"phone" | "otp">("phone");
  const [devOtp, setDevOtp] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function requestOtp(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");

    try {
      const result: any = await api("/api/auth/request-otp", {
        method: "POST",
        body: JSON.stringify({ phone, role: "owner" }),
      });
      setDevOtp(result.devOtp || "");
      setStep("otp");
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function verifyOtp(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");

    try {
      const result: any = await api("/api/auth/verify-otp", {
        method: "POST",
        body: JSON.stringify({ phone, role: "owner", code }),
      });

      saveTokens(result.accessToken, result.refreshToken);

      if (result.tenant && !result.tenant.onboarded) {
        router.replace("/onboarding");
      } else {
        router.replace("/");
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#f8faf9] px-5 py-10">
      <div className="w-full max-w-md rounded-3xl border border-gray-100 bg-white p-8 shadow-sm">
        <div className="mb-8 flex items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-600 text-2xl font-bold text-white">ب</div>
          <div>
            <h1 className="text-2xl font-bold">BolKhaTa</h1>
            <p className="text-sm text-gray-400">Business management</p>
          </div>
        </div>

        <h2 className="text-xl font-bold">Welcome back</h2>
        <p className="mt-2 text-sm text-gray-500">
          {step === "phone" ? "Enter your phone number to receive an OTP." : "Enter the six-digit verification code."}
        </p>

        <form onSubmit={step === "phone" ? requestOtp : verifyOtp} className="mt-7 space-y-5">
          <div>
            <label className="mb-2 block text-sm font-medium">Phone number</label>
            <input
              required
              minLength={10}
              maxLength={20}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              disabled={step === "otp"}
              placeholder="03XXXXXXXXX"
              className="w-full rounded-xl border border-gray-200 px-4 py-3 outline-none focus:border-emerald-500"
            />
          </div>

          {step === "otp" && (
            <div>
              <label className="mb-2 block text-sm font-medium">OTP code</label>
              <input
                required
                pattern="[0-9]{6}"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="6-digit code"
                className="w-full rounded-xl border border-gray-200 px-4 py-3 tracking-[0.4em] outline-none focus:border-emerald-500"
              />
              {devOtp && (
                <p className="mt-2 text-xs text-emerald-700">
                  Development OTP: <strong>{devOtp}</strong>
                </p>
              )}
            </div>
          )}

          {error && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-600">{error}</p>}

          <button disabled={loading} className="w-full rounded-xl bg-emerald-600 py-3 font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
            {loading ? "Please wait..." : step === "phone" ? "Send OTP" : "Verify and sign in"}
          </button>

          {step === "otp" && (
            <button type="button" onClick={() => { setStep("phone"); setCode(""); setError(""); }} className="w-full text-sm text-gray-500 hover:text-gray-900">
              Change phone number
            </button>
          )}
        </form>
      </div>
    </main>
  );
}
