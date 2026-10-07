import { useEffect, useRef, useState } from "react"
import { Camera, Loader2, Trash2, X } from "lucide-react"
import { UserAvatar } from "@/components/common/UserAvatar"
import { useAuthStore, mapBackendUser } from "@/store/useAuthStore"
import { useToastStore } from "@/store/useToastStore"
import { userApi, describeApiError } from "@/lib/api"

const OUTPUT_SIZE = 320 // px, square
const MAX_UPLOAD_BYTES = 240 * 1024 // stays under the server's 256 KB cap
const MAX_SOURCE_BYTES = 15 * 1024 * 1024

/**
 * Centre-crop the picked image to a square and resize it to OUTPUT_SIZE,
 * returning a JPEG data URL small enough to upload. Doing this in the browser
 * keeps the upload tiny and strips EXIF data (including GPS location).
 */
async function toSquareJpeg(file: File): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error("unreadable"))
      el.src = url
    })
    const side = Math.min(img.naturalWidth, img.naturalHeight)
    const sx = (img.naturalWidth - side) / 2
    const sy = (img.naturalHeight - side) / 2
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = OUTPUT_SIZE
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("no canvas")
    ctx.fillStyle = "#ffffff" // transparent PNGs get a white background, not black
    ctx.fillRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE)
    ctx.imageSmoothingQuality = "high"
    ctx.drawImage(img, sx, sy, side, side, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE)

    for (const quality of [0.88, 0.8, 0.7, 0.6, 0.5]) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality)
      if ((dataUrl.length * 3) / 4 <= MAX_UPLOAD_BYTES) return dataUrl
    }
    throw new Error("too large")
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * The profile header's photo: shows the current picture (or initials) with a
 * camera button to change it. A picked image is previewed first and only
 * saved when the user confirms; removing asks for confirmation too.
 */
export function ProfilePhotoEditor({ name }: { name: string }) {
  const user = useAuthStore((s) => s.user)
  const updateProfile = useAuthStore((s) => s.updateProfile)
  const addToast = useToastStore((s) => s.addToast)
  const inputRef = useRef<HTMLInputElement>(null)

  const [preview, setPreview] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [busy, setBusy] = useState<"processing" | "saving" | "removing" | null>(null)
  const hasPhoto = !!user?.avatarUrl
  const dialogOpen = !!preview || confirmRemove

  // Escape closes the dialog, as people expect.
  useEffect(() => {
    if (!dialogOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        setPreview(null)
        setConfirmRemove(false)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [dialogOpen, busy])

  const pickFile = () => inputRef.current?.click()

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = "" // picking the same file again must still fire onChange
    if (!file) return
    if (!file.type.startsWith("image/")) {
      addToast({ message: "Choose an image file (JPG, PNG or WebP).", variant: "error" })
      return
    }
    if (file.size > MAX_SOURCE_BYTES) {
      addToast({ message: "That image is over 15 MB. Choose a smaller one.", variant: "error" })
      return
    }
    setBusy("processing")
    try {
      setPreview(await toSquareJpeg(file))
    } catch {
      addToast({ message: "Couldn't read that image. Try a JPG or PNG.", variant: "error" })
    } finally {
      setBusy(null)
    }
  }

  const save = async () => {
    if (!preview) return
    setBusy("saving")
    try {
      const { user: updated } = await userApi.uploadAvatar(preview)
      updateProfile(mapBackendUser(updated))
      setPreview(null)
      addToast({ message: "Profile photo updated", variant: "success" })
    } catch (err) {
      addToast({ message: describeApiError(err), variant: "error" })
    } finally {
      setBusy(null)
    }
  }

  const remove = async () => {
    setBusy("removing")
    try {
      const { user: updated } = await userApi.removeAvatar()
      updateProfile(mapBackendUser(updated))
      setConfirmRemove(false)
      addToast({ message: "Profile photo removed", variant: "success" })
    } catch (err) {
      addToast({ message: describeApiError(err), variant: "error" })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex shrink-0 flex-col items-center gap-2">
      <div className="relative">
        <UserAvatar
          name={name}
          url={user?.avatarUrl}
          className="h-20 w-20 sm:h-24 sm:w-24 rounded-full text-2xl sm:text-3xl ring-4 ring-white shadow-md"
        />
        <button
          type="button"
          onClick={pickFile}
          disabled={!!busy}
          aria-label={hasPhoto ? "Change profile photo" : "Add profile photo"}
          title={hasPhoto ? "Change photo" : "Add photo"}
          className="absolute -bottom-0.5 -right-0.5 flex h-9 w-9 items-center justify-center rounded-full border-2 border-white bg-[#3B82F6] text-white shadow-md transition-colors hover:bg-[#2563EB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3B82F6] focus-visible:ring-offset-2 disabled:opacity-60"
        >
          {busy === "processing" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
        </button>
        <input ref={inputRef} type="file" accept="image/*" className="hidden" onChange={onFile} />
      </div>

      <div className="flex items-center gap-3 text-[12px] font-medium">
        <button type="button" onClick={pickFile} disabled={!!busy} className="text-[#3B82F6] hover:underline disabled:opacity-60">
          {hasPhoto ? "Change photo" : "Add photo"}
        </button>
        {hasPhoto && (
          <>
            <span className="text-[#CBD5E1]">·</span>
            <button type="button" onClick={() => setConfirmRemove(true)} disabled={!!busy} className="text-[#64748B] hover:text-[#DC2626] disabled:opacity-60">
              Remove
            </button>
          </>
        )}
      </div>

      {dialogOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !busy) {
              setPreview(null)
              setConfirmRemove(false)
            }
          }}
        >
          <div role="dialog" aria-modal="true" aria-labelledby="photo-dialog-title" className="relative w-full max-w-sm rounded-2xl bg-white p-6 shadow-2xl">
            <button
              type="button"
              onClick={() => {
                setPreview(null)
                setConfirmRemove(false)
              }}
              disabled={!!busy}
              aria-label="Close"
              className="absolute right-3 top-3 rounded-lg p-1.5 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A]"
            >
              <X className="h-4 w-4" />
            </button>

            {preview ? (
              <>
                <h2 id="photo-dialog-title" className="text-center font-display text-[18px] font-semibold text-[#0F172A]">
                  Use this as your profile photo?
                </h2>
                <p className="mt-1 text-center text-[13px] text-[#64748B]">This is how others will see you in IntelliMeet.</p>
                <div className="my-6 flex items-end justify-center gap-5">
                  <img src={preview} alt="New profile photo, large preview" className="h-32 w-32 rounded-full object-cover shadow-md ring-4 ring-[#EFF6FF]" />
                  <img src={preview} alt="New profile photo, small preview" className="h-10 w-10 rounded-full object-cover shadow" />
                </div>
                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  <button
                    type="button"
                    onClick={pickFile}
                    disabled={!!busy}
                    className="h-10 rounded-lg border border-[#E2E8F0] px-4 text-[14px] font-medium text-[#334155] hover:bg-[#F8FAFC] disabled:opacity-60"
                  >
                    Choose another
                  </button>
                  <button
                    type="button"
                    onClick={save}
                    disabled={!!busy}
                    className="flex h-10 items-center justify-center gap-2 rounded-lg bg-[#3B82F6] px-5 text-[14px] font-semibold text-white hover:bg-[#2563EB] disabled:opacity-60"
                  >
                    {busy === "saving" && <Loader2 className="h-4 w-4 animate-spin" />}
                    Save photo
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-[#FEF2F2] text-[#DC2626]">
                  <Trash2 className="h-5 w-5" />
                </div>
                <h2 id="photo-dialog-title" className="text-center font-display text-[18px] font-semibold text-[#0F172A]">
                  Remove your profile photo?
                </h2>
                <p className="mt-1 text-center text-[13px] text-[#64748B]">Your initials will be shown instead. You can add a photo again any time.</p>
                <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  <button
                    type="button"
                    onClick={() => setConfirmRemove(false)}
                    disabled={!!busy}
                    className="h-10 rounded-lg border border-[#E2E8F0] px-4 text-[14px] font-medium text-[#334155] hover:bg-[#F8FAFC] disabled:opacity-60"
                  >
                    Keep photo
                  </button>
                  <button
                    type="button"
                    onClick={remove}
                    disabled={!!busy}
                    className="flex h-10 items-center justify-center gap-2 rounded-lg bg-[#DC2626] px-5 text-[14px] font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-60"
                  >
                    {busy === "removing" && <Loader2 className="h-4 w-4 animate-spin" />}
                    Remove photo
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
