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
 * when testing on a second device over Wi-Fi). Detect that up front and say
 * so, instead of rendering a Google button that can only fail.
 */
function googleUnavailableReason(): string | null {
  if (!CLIENT_ID) return "Google sign-in isn't configured on this server."
  const host = window.location.hostname
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")
  if (isIp) return "Google sign-in isn't available when the app is opened by IP address. Use your email and password on this device."
  return null
}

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
          ? err.status === 401
            ? "Google sign-in was rejected by the server. Check that the frontend and backend use the same Google Client ID."
            : err.message
          : "Google authentication failed. Please try again."
      )
    } finally {
      setIsLoading(false)
    }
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
