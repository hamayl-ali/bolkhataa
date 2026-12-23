const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

export function getToken() {
  if (typeof window === "undefined") return null;
  return localStorage.getItem("bolkhata_access_token");
}

export function saveTokens(accessToken: string, refreshToken: string) {
  localStorage.setItem("bolkhata_access_token", accessToken);
  localStorage.setItem("bolkhata_refresh_token", refreshToken);
}

export function clearTokens() {
  localStorage.removeItem("bolkhata_access_token");
  localStorage.removeItem("bolkhata_refresh_token");
}

export async function api<T = any>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getToken();

  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
    cache: "no-store",
  });

  const data = await response.json().catch(() => ({}));

  if (response.status === 401) {
    clearTokens();
    if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
      window.location.href = "/login";
    }
  }

  if (!response.ok) {
    throw new Error(data.error || data.message || `Request failed (${response.status})`);
  }

  return data as T;
}

export function money(value: number | undefined | null) {
  return `Rs. ${Number(value || 0).toLocaleString("en-PK")}`;
}

export function formatDate(value: string | Date | undefined) {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("en-PK", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}
