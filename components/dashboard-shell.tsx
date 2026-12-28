"use client";

import { useEffect, useState } from "react";
import Sidebar from "@/components/sidebar";
import TopBar from "@/components/top-bar";
import { readCache } from "@/lib/client-cache";
import {
  loadRecentPosts,
  postLibraryKey,
  POSTS_MAX_AGE_MS,
} from "@/lib/recent-posts";

// Accounts whose posts are loaded ahead. Kept low so that opening the app never
// sends Instagram a burst of requests.
const ACCOUNTS_LOADED_AHEAD = 3;

interface DashboardShellProps {
  children: React.ReactNode;
  workspaceName: string;
  instagramUsername: string | null;
  instagramAccountCount: number;
  /** Comma-separated, newest connection first. */
  instagramAccountIds: string;
}

export default function DashboardShell({
  children,
  workspaceName,
  instagramUsername,
  instagramAccountCount,
  instagramAccountIds,
}: DashboardShellProps) {
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Post pictures are the slowest thing the campaign pages wait for, so start
  // on them as soon as the dashboard opens.
  useEffect(() => {
    const ids = instagramAccountIds.split(",").filter(Boolean);
    for (const id of ids.slice(0, ACCOUNTS_LOADED_AHEAD)) {
      if (readCache(postLibraryKey(id), POSTS_MAX_AGE_MS).stale) {
        void loadRecentPosts(id);
      }
    }
  }, [instagramAccountIds]);

  return (
    // h-dvh, not h-screen: on mobile browsers the URL bar eats into 100vh, which
    // would push the composer and pagination controls below the fold.
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      <Sidebar
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        workspaceName={workspaceName}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TopBar
          onMenuClick={() => setSidebarOpen(true)}
          instagramUsername={instagramUsername}
          instagramAccountCount={instagramAccountCount}
        />

        {/* overflow-x-hidden: enabling vertical scrolling makes the browser
            allow horizontal scrolling too, which lets a wide child drag the
            whole page sideways on a phone. */}
        <main className="flex-1 overflow-y-auto overflow-x-hidden">
          <div className="px-4 lg:px-8 py-5 sm:py-6 max-w-7xl mx-auto">
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
