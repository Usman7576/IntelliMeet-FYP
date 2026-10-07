import { useState } from "react"
import { GoogleLogin, type CredentialResponse } from "@react-oauth/google"
import { Info } from "lucide-react"
import { useAuthStore, mapBackendUser } from "@/store/useAuthStore"
import { authApi, ApiError } from "@/lib/api"
import { usePostLoginRedirect } from "@/components/auth/usePostLoginRedirect"

interface GoogleAuthButtonProps {
  onError?: (msg: string) => void
}

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || ""

/**
 * Google only accepts sign-in from origins registered on the OAuth client,
 * and it refuses raw IP addresses outright (e.g. https://192.168.1.5:5173
 * when testing on a second device over Wi-Fi). For an IPv4 address we can
 * offer the same page on its nip.io name (192-168-1-5.nip.io), a public DNS
 * name that resolves to the same IP and that Google does accept.
 */
function nipIoUrl(): string | null {
  const { hostname, port, pathname, search } = window.location
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return null
  return `https://${hostname.replace(/\./g, "-")}.nip.io${port ? `:${port}` : ""}${pathname}${search}`
}

function googleUnavailableReason(): string | null {
  if (!CLIENT_ID) return "Google sign-in isn't configured on this server."
  const host = window.location.hostname
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")
  if (isIp) return "Google sign-in can't run on an IP address."
  return null
}

const GoogleMark = () => (
  <svg viewBox="0 0 48 48" className="h-[18px] w-[18px]" aria-hidden="true">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
  </svg>
)

export function GoogleAuthButton({ onError }: GoogleAuthButtonProps) {
  const redirectAfterLogin = usePostLoginRedirect()
  const login = useAuthStore((state) => state.login)
  const [isLoading, setIsLoading] = useState(false)
  const unavailable = googleUnavailableReason()

  const handleSuccess = async (credentialResponse: CredentialResponse) => {
    setIsLoading(true)
    try {
      const token = credentialResponse.credential
      if (!token) throw new Error("No credential received")

      const data = await authApi.googleAuth(token)
      login(data.token, mapBackendUser(data.user))
      redirectAfterLogin()
    } catch (err) {
      console.error("[GoogleAuthButton] Authentication error:", err)
      onError?.(
        err instanceof ApiError
          ? err.message === "Invalid Google ID token"
            ? "Google sign-in couldn't be verified. Please try again, and contact support if it keeps happening."
            : err.message
          : "Google authentication failed. Please try again."
      )
    } finally {
      setIsLoading(false)
    }
  }

  const switchUrl = unavailable && CLIENT_ID ? nipIoUrl() : null
  if (switchUrl) {
    return (
      <a
        href={switchUrl}
        className="flex h-10 w-full items-center justify-center gap-2.5 rounded-md border border-[#DADCE0] bg-white text-[14px] font-medium text-[#3C4043] transition-colors hover:bg-[#F8FAFF] hover:border-[#D2E3FC]"
      >
        <GoogleMark />
        Continue with Google
      </a>
    )
  }

  if (unavailable) {
    return (
      <p className="flex w-full items-start gap-2 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2.5 text-[13px] text-[#64748B]">
        <Info className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{unavailable}</span>
      </p>
    )
  }

  return (
    <div className={`w-full flex justify-center [&>div]:w-full ${isLoading ? "opacity-50 pointer-events-none" : ""}`}>
      <GoogleLogin
        onSuccess={handleSuccess}
        onError={() => onError?.("Google sign-in was cancelled or blocked. Allow pop-ups for this site and try again.")}
        theme="outline"
        size="large"
        width="380px"
        text="continue_with"
      />
    </div>
  )
}
