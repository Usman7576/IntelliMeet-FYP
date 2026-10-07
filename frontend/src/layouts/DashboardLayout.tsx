import { useState, useEffect, useRef } from "react"
import { Outlet, Link, useLocation, useNavigate } from "react-router-dom"
import {
  LayoutDashboard, Video, ClipboardList, Settings, User as UserIcon, LogOut, Bell, Menu, CalendarPlus, Clock,
  Radio, CalendarX, Loader2,
} from "lucide-react"
import { useAuthStore } from "@/store/useAuthStore"
import { PageTransition } from "@/components/layout/PageTransition"
import { AnimatePresence, motion } from "framer-motion"
import { ToastContainer } from "@/components/ui/ToastContainer"
import { Logo } from "@/components/common/Logo"
import { useNotifications, type NotificationKind } from "@/hooks/useNotifications"
import { relativeTime } from "@/lib/schedule"

/** "Muhammad Sohaib" → "MS", "Ali" → "AL", "" → "?" */
function initialsOf(name?: string | null): string {
  const parts = (name || "").trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return "?"
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

/** Profile photo when there is one (Google sign-in), otherwise initials. */
function UserAvatar({ name, url, className }: { name?: string | null; url?: string | null; className: string }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [url])
  if (url && !broken) {
    return (
      <img
        src={url}
        alt=""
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

const NOTIFICATION_STYLE: Record<NotificationKind, { icon: typeof Bell; className: string }> = {
  invitation: { icon: CalendarPlus, className: "bg-[#EEF2FF] text-[#4F46E5]" },
  starting: { icon: Clock, className: "bg-[#FEF3C7] text-[#D97706]" },
  live: { icon: Radio, className: "bg-[#DCFCE7] text-[#15803D]" },
  cancelled: { icon: CalendarX, className: "bg-[#FEF2F2] text-[#DC2626]" },
}

export function DashboardLayout() {
  const location = useLocation()
  const navigate = useNavigate()
  const { user, logout } = useAuthStore()
  
  const [showBellDropdown, setShowBellDropdown] = useState(false)
  const [showProfileDropdown, setShowProfileDropdown] = useState(false)
  // Drawer state for phones. On lg: and up the sidebar is always visible and
  // this is ignored.
  const [isSidebarOpen, setIsSidebarOpen] = useState(false)
  // Built from the user's real meetings: invitations, meetings starting
  // soon, meetings in progress and cancellations. See useNotifications.
  const feed = useNotifications(user?.id)

  const bellRef = useRef<HTMLDivElement>(null)
  const profileRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (bellRef.current && !bellRef.current.contains(event.target as Node)) {
        setShowBellDropdown(false)
      }
      if (profileRef.current && !profileRef.current.contains(event.target as Node)) {
        setShowProfileDropdown(false)
      }
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [])

  const hasUnread = feed.unreadCount > 0
  
  const handleLogout = () => {
    logout()
    // `replace` drops the dashboard URL from history, so Back after signing
    // out cannot even attempt to return to it. (ProtectedRoute would reject it
    // anyway now the store is cleared — this just avoids the visible bounce.)
    navigate('/login', { replace: true })
  }
  
  const navItems = [
    { name: "Dashboard", path: "/dashboard", icon: LayoutDashboard },
    { name: "New Meeting", path: "/meeting/create", icon: Video },
    { name: "My Meetings", path: "/dashboard/meetings", icon: ClipboardList },
    { name: "Settings", path: "/settings", icon: Settings },
    { name: "Profile", path: "/profile", icon: UserIcon },
  ]

  // The header used to be hard-coded to "Dashboard" on every page, so Profile
  // and Settings both announced themselves as the dashboard. Derive it from the
  // route instead. Longest match wins so /dashboard/meetings beats /dashboard.
  const pageTitle =
    [...navItems]
      .sort((a, b) => b.path.length - a.path.length)
      .find((item) => location.pathname === item.path || location.pathname.startsWith(item.path + '/'))
      ?.name ?? 'Dashboard'

  // Close the drawer whenever the route changes, so tapping a nav link on a
  // phone does not leave the menu covering the page it just opened.
  useEffect(() => {
    setIsSidebarOpen(false)
  }, [location.pathname])

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[#F8FAFC] font-body text-[#0F172A]">
      
      {/* Backdrop for the mobile drawer. Tapping it closes the menu. */}
      {isSidebarOpen && (
        <div
          onClick={() => setIsSidebarOpen(false)}
          aria-hidden="true"
          className="fixed inset-0 z-30 bg-black/40 lg:hidden"
        />
      )}

      {/* Sidebar.
          On a phone this is a slide-in drawer: a fixed 260px panel that starts
          off-screen and is opened by the header's menu button. From lg: up it
          returns to being a normal column in the flex row, exactly as before.
          Previously it was always a 260px column, which on a 375px screen left
          barely a hundred pixels for the actual page. */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-[260px] flex-shrink-0 flex flex-col border-r bg-white border-[#E2E8F0] transition-transform duration-200 lg:static lg:z-auto lg:translate-x-0 ${
          isSidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        
        {/* Logo Area */}
        <div className="p-6 pb-4">
          <Link to="/dashboard" className="flex items-center mb-6">
            <Logo size={32} className="text-black dark:text-white" />
          </Link>
          
          {/* User Profile Mini Section */}
          <div className="flex items-center gap-3">
            <UserAvatar name={user?.name} url={user?.avatarUrl} className="h-10 w-10 shrink-0 rounded-full text-sm" />
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-[14px] font-medium text-[#0F172A]">
                {user?.name || 'User'}
              </span>
              <span className="truncate text-[12px] text-[#64748B]" title={user?.email}>
                {user?.email || ''}
              </span>
            </div>
          </div>
        </div>

        <div className="h-[1px] mx-6 mb-4 bg-[#E2E8F0]" />

        {/* Navigation Links */}
        <nav className="flex-1 px-3 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const isActive = location.pathname === item.path || (item.path !== '/dashboard' && location.pathname.startsWith(item.path))
            return (
              <Link
                key={item.name}
                to={item.path}
                className={`flex items-center gap-3 px-3 h-[40px] rounded-lg text-[14px] font-medium transition-colors ${
                  isActive 
                    ? 'bg-[#EFF6FF] text-[#3B82F6]'
                    : 'text-[#64748B] hover:bg-[#F8FAFC] hover:text-[#0F172A]'
                }`}
              >
                <item.icon className="h-4 w-4" />
                {item.name}
              </Link>
            )
          })}
        </nav>

        {/* Bottom Sign Out */}
        <div className="p-4 mt-auto">
          <button onClick={handleLogout} className="flex items-center gap-2 text-[13px] font-medium w-full px-3 py-2 rounded-lg transition-colors text-[#64748B] hover:bg-[#F8FAFC] hover:text-[#0F172A]">
            <LogOut className="h-4 w-4" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        
        {/* Page Header */}
        <header className="h-[64px] bg-white border-b border-[#E2E8F0] flex items-center justify-between px-4 sm:px-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            {/* Opens the drawer. Hidden once the sidebar is permanently visible. */}
            <button
              onClick={() => setIsSidebarOpen(true)}
              aria-label="Open menu"
              className="lg:hidden -ml-1 flex h-10 w-10 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F8FAFC] hover:text-[#0F172A]"
            >
              <Menu className="h-5 w-5" />
            </button>
            <h1 className="truncate text-[18px] sm:text-[20px] font-semibold text-[#0F172A] font-display">
              {pageTitle}
            </h1>
          </div>

          <div className="flex items-center gap-4">
            <div className="flex items-center gap-4 relative">
              
              {/* Notification Dropdown */}
              <div className="relative" ref={bellRef}>
                <button 
                  onClick={() => {
                    if (!showBellDropdown) feed.refresh()
                    setShowBellDropdown(!showBellDropdown)
                    setShowProfileDropdown(false)
                  }}
                  aria-label={hasUnread ? `Notifications, ${feed.unreadCount} unread` : "Notifications"}
                  aria-expanded={showBellDropdown}
                  className="relative flex h-9 w-9 items-center justify-center text-[#64748B] hover:text-[#0F172A] hover:bg-[#F1F5F9] rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3B82F6]"
                >
                  <Bell className="h-5 w-5" />
                  {hasUnread && (
                    <span className="absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full border-2 border-white bg-[#DC2626] px-1 text-[10px] font-bold leading-none text-white">
                      {feed.unreadCount > 9 ? "9+" : feed.unreadCount}
                    </span>
                  )}
                </button>

                <AnimatePresence>
                  {showBellDropdown && (
                    <motion.div 
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 10 }}
                      transition={{ duration: 0.15 }}
                      className="absolute right-0 mt-2 w-[min(22rem,calc(100vw-2rem))] bg-white border border-[#E2E8F0] rounded-xl shadow-xl z-50 overflow-hidden"
                    >
                      <div className="px-4 py-3 border-b border-[#F1F5F9] flex items-center justify-between gap-2">
                        <span className="text-[14px] font-semibold text-[#0F172A]">
                          Notifications
                          {hasUnread && <span className="ml-1.5 text-[12px] font-medium text-[#64748B]">({feed.unreadCount} new)</span>}
                        </span>
                        {hasUnread && (
                          <button
                            onClick={feed.markAllRead}
                            className="text-[12px] text-[#3B82F6] hover:underline font-medium"
                          >
                            Mark all as read
                          </button>
                        )}
                      </div>
                      <div className="max-h-[22rem] overflow-y-auto divide-y divide-[#F1F5F9]">
                        {!feed.loaded ? (
                          <div className="flex justify-center py-8">
                            <Loader2 className="h-5 w-5 animate-spin text-[#3B82F6]" />
                          </div>
                        ) : feed.notifications.length === 0 ? (
                          <div className="px-4 py-8 text-center">
                            <Bell className="mx-auto mb-2 h-6 w-6 text-[#CBD5E1]" />
                            <p className="text-[13px] font-medium text-[#334155]">You're all caught up</p>
                            <p className="mt-1 text-[12px] text-[#94A3B8]">
                              {feed.error
                                ? "Couldn't load notifications. Check your connection."
                                : "Invitations and meeting reminders will appear here."}
                            </p>
                          </div>
                        ) : (
                          feed.notifications.map((n) => {
                            const style = NOTIFICATION_STYLE[n.kind]
                            const Icon = style.icon
                            return (
                              <button
                                key={n.id}
                                type="button"
                                onClick={() => {
                                  feed.markRead([n.id])
                                  setShowBellDropdown(false)
                                  navigate(n.href)
                                }}
                                className={`flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-[#F8FAFC] ${!n.read ? 'bg-[#EFF6FF]/40' : ''}`}
                              >
                                <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${style.className}`}>
                                  <Icon className="h-4 w-4" />
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className={`block text-[13px] leading-snug text-[#0F172A] break-words ${!n.read ? 'font-semibold' : ''}`}>{n.title}</span>
                                  <span className="mt-0.5 block text-[12px] leading-snug text-[#64748B] break-words">{n.body}</span>
                                  {!n.timeless && <span className="mt-1 block text-[11px] text-[#94A3B8]">{relativeTime(n.at)}</span>}
                                </span>
                                {!n.read && <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[#3B82F6]" aria-label="Unread" />}
                              </button>
                            )
                          })
                        )}
                      </div>
                      <Link
                        to="/dashboard/meetings"
                        onClick={() => setShowBellDropdown(false)}
                        className="block border-t border-[#F1F5F9] px-4 py-2.5 text-center text-[12px] font-medium text-[#3B82F6] hover:bg-[#F8FAFC]"
                      >
                        View all meetings
                      </Link>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* Profile Dropdown */}
              <div className="relative" ref={profileRef}>
                <button 
                  onClick={() => {
                    setShowProfileDropdown(!showProfileDropdown)
                    setShowBellDropdown(false)
                  }}
                  aria-label="Account menu"
                  aria-expanded={showProfileDropdown}
                  title={user?.name}
                  className="rounded-full border-2 border-transparent hover:border-[#3B82F6]/30 transition-all cursor-pointer select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3B82F6]"
                >
                  <UserAvatar name={user?.name} url={user?.avatarUrl} className="h-8 w-8 rounded-full text-xs" />
                </button>

                <AnimatePresence>
                  {showProfileDropdown && (
                    <motion.div 
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 10 }}
                      transition={{ duration: 0.15 }}
                      className="absolute right-0 mt-2 w-56 bg-white border border-[#E2E8F0] rounded-xl shadow-xl z-50 overflow-hidden py-1"
                    >
                      <div className="flex items-center gap-3 px-4 py-3 border-b border-[#F1F5F9] bg-[#F8FAFC]/50">
                        <UserAvatar name={user?.name} url={user?.avatarUrl} className="h-9 w-9 shrink-0 rounded-full text-xs" />
                        <div className="min-w-0">
                          <p className="text-[13px] font-semibold text-[#0F172A] truncate">{user?.name || 'User'}</p>
                          <p className="text-[11px] text-[#64748B] truncate mt-0.5">{user?.email || ''}</p>
                        </div>
                      </div>
                      <div className="py-1">
                        <Link 
                          to="/profile" 
                          onClick={() => setShowProfileDropdown(false)}
                          className="flex items-center gap-2 px-4 py-2 text-[13px] text-[#334155] hover:bg-[#F8FAFC] transition-colors"
                        >
                          <UserIcon className="h-4 w-4 text-[#64748B]" />
                          My Profile
                        </Link>
                        <Link 
                          to="/settings" 
                          onClick={() => setShowProfileDropdown(false)}
                          className="flex items-center gap-2 px-4 py-2 text-[13px] text-[#334155] hover:bg-[#F8FAFC] transition-colors"
                        >
                          <Settings className="h-4 w-4 text-[#64748B]" />
                          Settings
                        </Link>
                      </div>
                      <div className="border-t border-[#F1F5F9] py-1">
                        <button 
                          onClick={() => {
                            setShowProfileDropdown(false)
                            handleLogout()
                          }}
                          className="flex items-center gap-2 px-4 py-2 text-[13px] text-[#DC2626] hover:bg-[#FEF2F2] transition-colors w-full text-left"
                        >
                          <LogOut className="h-4 w-4" />
                          Sign Out
                        </button>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

            </div>
          </div>
        </header>

        {/* Page Content Scrollable Area */}
        <main className="flex-1 overflow-y-auto bg-[#F8FAFC]">
          <AnimatePresence mode="wait">
            <PageTransition key={location.pathname}>
              <Outlet />
            </PageTransition>
          </AnimatePresence>
        </main>

      </div>
      <ToastContainer />
    </div>
  )
}
