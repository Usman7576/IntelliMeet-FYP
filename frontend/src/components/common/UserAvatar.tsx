import { useEffect, useState } from "react"

/** "Muhammad Sohaib" → "MS", "Ali" → "AL", "" → "?" */
export function initialsOf(name?: string | null): string {
  const parts = (name || "").trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return "?"
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

/**
 * The user's profile photo (from Google sign-in) or, when there is none or
 * it fails to load, their initials. `className` sets size, shape and text size.
 */
export function UserAvatar({ name, url, className }: { name?: string | null; url?: string | null; className: string }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [url])

  if (url && !broken) {
    return (
      <img
        src={url}
        alt={name ? `${name}'s profile photo` : "Profile photo"}
        // Google's photo CDN refuses hot-linked requests that carry a referrer.
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className={`${className} object-cover`}
      />
    )
  }
  return (
    <span className={`${className} flex items-center justify-center bg-[#EFF6FF] font-semibold text-[#3B82F6]`} aria-hidden="true">
      {initialsOf(name)}
    </span>
  )
}
