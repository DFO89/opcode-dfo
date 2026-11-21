import React, { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { ArrowLeft, ArrowRight, PanelLeft } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { TooltipProvider, TooltipSimple } from '@/components/ui/tooltip-modern';
import { isTauriRuntime } from '@/lib/apiAdapter';
import { cn } from '@/lib/utils';

interface CustomTitlebarProps {
  /** Go back to the previously active chat/tab/view */
  onBackClick?: () => void;
  /** Whether there is anywhere to go back to */
  canGoBack?: boolean;
  /** Name of the place "back" returns to (tooltip) */
  backTitle?: string | null;
  /** Return into the place "back" just left (DFO fork) */
  onForwardClick?: () => void;
  /** Whether there is anywhere to go forward to */
  canGoForward?: boolean;
  /** Name of the place "forward" returns to (tooltip) */
  forwardTitle?: string | null;
  /** Toggle the left sidebar (DFO fork) */
  onToggleSidebar?: () => void;
}

/** Windows-style caption glyphs, drawn at 10px like the native ones. */
const CaptionIcon: React.FC<{ kind: 'minimize' | 'maximize' | 'restore' | 'close' }> = ({ kind }) => (
  <svg
    width="10"
    height="10"
    viewBox="0 0 10 10"
    fill="none"
    stroke="currentColor"
    strokeWidth="1"
    shapeRendering="crispEdges"
    aria-hidden="true"
  >
    {kind === 'minimize' && <path d="M0 5.5h10" />}
    {kind === 'maximize' && <rect x="0.5" y="0.5" width="9" height="9" />}
    {kind === 'restore' && (
      <>
        <rect x="0.5" y="2.5" width="7" height="7" />
        <path d="M2.5 2.5V0.5h7v7h-2" />
      </>
    )}
    {kind === 'close' && <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" shapeRendering="geometricPrecision" />}
  </svg>
);

export const CustomTitlebar: React.FC<CustomTitlebarProps> = ({
  onBackClick,
  canGoBack = false,
  backTitle,
  onForwardClick,
  canGoForward = false,
  forwardTitle,
  onToggleSidebar
}) => {
  const [isMaximized, setIsMaximized] = useState(false);
  const [hasWindowControls] = useState(() => isTauriRuntime());

  // Track the maximized state so the middle button shows maximize or restore
  useEffect(() => {
    if (!hasWindowControls) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    try {
      const appWindow = getCurrentWindow();
      const sync = () => {
        appWindow
          .isMaximized()
          .then((maximized) => {
            if (!disposed) setIsMaximized(maximized);
          })
          .catch(() => {});
      };
      sync();
      appWindow
        .onResized(() => sync())
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    } catch (error) {
      console.error('Failed to track window state:', error);
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [hasWindowControls]);

  const handleMinimize = async () => {
    try {
      const window = getCurrentWindow();
      await window.minimize();
      console.log('Window minimized successfully');
    } catch (error) {
      console.error('Failed to minimize window:', error);
    }
  };

  const handleMaximize = async () => {
    try {
      const window = getCurrentWindow();
      await window.toggleMaximize();
      setIsMaximized(await window.isMaximized());
    } catch (error) {
      console.error('Failed to maximize/unmaximize window:', error);
    }
  };

  const handleClose = async () => {
    try {
      const window = getCurrentWindow();
      await window.close();
      console.log('Window closed successfully');
    } catch (error) {
      console.error('Failed to close window:', error);
    }
  };

  return (
    <TooltipProvider>
    <div
      className="relative z-[200] h-11 bg-background/95 backdrop-blur-sm flex items-stretch select-none border-b border-border/50 tauri-drag"
      data-tauri-drag-region
    >
      {/* Left side - Back to the home page / previous view, Forward into the place just left */}
      <div className="flex items-center gap-0.5 pl-2 tauri-no-drag">
        {/* DFO fork: sidebar toggle */}
        {onToggleSidebar && (
          <TooltipSimple content="Toggle sidebar (Ctrl+`)" side="bottom">
            <motion.button
              onClick={(e) => {
                e.stopPropagation();
                onToggleSidebar();
              }}
              whileTap={{ scale: 0.97 }}
              transition={{ duration: 0.15 }}
              aria-label="Toggle sidebar"
              className="p-2 rounded-md transition-colors tauri-no-drag hover:bg-accent hover:text-accent-foreground"
            >
              <PanelLeft size={16} />
            </motion.button>
          </TooltipSimple>
        )}
        {onBackClick && (
          <TooltipSimple
            content={canGoBack ? `Back to ${backTitle || 'previous'} (Alt+Left)` : 'Nothing to go back to'}
            side="bottom"
          >
            <motion.button
              onClick={(e) => {
                e.stopPropagation();
                if (canGoBack) onBackClick();
              }}
              whileTap={canGoBack ? { scale: 0.97 } : undefined}
              transition={{ duration: 0.15 }}
              aria-disabled={!canGoBack}
              aria-label="Back"
              className={cn(
                "p-2 rounded-md transition-colors tauri-no-drag",
                canGoBack
                  ? "hover:bg-accent hover:text-accent-foreground"
                  : "opacity-40 cursor-default"
              )}
            >
              <ArrowLeft size={16} />
            </motion.button>
          </TooltipSimple>
        )}
        {onForwardClick && (
          <TooltipSimple
            content={canGoForward ? `Forward to ${forwardTitle || 'next'} (Alt+Right)` : 'Nothing to go forward to'}
            side="bottom"
          >
            <motion.button
              onClick={(e) => {
                e.stopPropagation();
                if (canGoForward) onForwardClick();
              }}
              whileTap={canGoForward ? { scale: 0.97 } : undefined}
              transition={{ duration: 0.15 }}
              aria-disabled={!canGoForward}
              aria-label="Forward"
              className={cn(
                "p-2 rounded-md transition-colors tauri-no-drag",
                canGoForward
                  ? "hover:bg-accent hover:text-accent-foreground"
                  : "opacity-40 cursor-default"
              )}
            >
              <ArrowRight size={16} />
            </motion.button>
          </TooltipSimple>
        )}
      </div>

      {/* Center - empty space is the drag region (double-click maximizes) */}
      <div className="flex-1 min-w-0 h-full" data-tauri-drag-region />

      {/* Window controls - Windows style, on the right */}
      {hasWindowControls && (
        <div className="flex items-stretch tauri-no-drag">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleMinimize();
            }}
            className="w-[46px] flex items-center justify-center text-foreground/80 hover:bg-foreground/10 hover:text-foreground active:bg-foreground/15 transition-colors duration-100 tauri-no-drag"
            title="Minimize"
            aria-label="Minimize"
          >
            <CaptionIcon kind="minimize" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleMaximize();
            }}
            className="w-[46px] flex items-center justify-center text-foreground/80 hover:bg-foreground/10 hover:text-foreground active:bg-foreground/15 transition-colors duration-100 tauri-no-drag"
            title={isMaximized ? 'Restore Down' : 'Maximize'}
            aria-label={isMaximized ? 'Restore Down' : 'Maximize'}
          >
            <CaptionIcon kind={isMaximized ? 'restore' : 'maximize'} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleClose();
            }}
            className="w-[46px] flex items-center justify-center text-foreground/80 hover:bg-[#c42b1c] hover:text-white active:bg-[#c42b1c]/80 active:text-white transition-colors duration-100 tauri-no-drag"
            title="Close"
            aria-label="Close"
          >
            <CaptionIcon kind="close" />
          </button>
        </div>
      )}
    </div>
    </TooltipProvider>
  );
};
