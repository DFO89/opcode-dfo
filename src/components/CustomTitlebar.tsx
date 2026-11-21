import React, { useState, useRef, useEffect } from 'react';
import { motion } from 'framer-motion';
import { Settings, ArrowLeft, ArrowRight, Bot, BarChart3, FileText, Network, Info, MoreVertical } from 'lucide-react';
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
  onSettingsClick?: () => void;
  onAgentsClick?: () => void;
  onUsageClick?: () => void;
  onClaudeClick?: () => void;
  onMCPClick?: () => void;
  onInfoClick?: () => void;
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
  onSettingsClick,
  onAgentsClick,
  onUsageClick,
  onClaudeClick,
  onMCPClick,
  onInfoClick
}) => {
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [hasWindowControls] = useState(() => isTauriRuntime());
  const dropdownRef = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsDropdownOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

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

      {/* Right side - Navigation icons with improved spacing */}
      <div className="flex items-center pr-3 gap-3 tauri-no-drag">
        {/* Primary actions group */}
        <div className="flex items-center gap-1">
          {onAgentsClick && (
            <TooltipSimple content="Agents" side="bottom">
              <motion.button
                onClick={onAgentsClick}
                whileTap={{ scale: 0.97 }}
                transition={{ duration: 0.15 }}
                className="p-2 rounded-md hover:bg-accent hover:text-accent-foreground transition-colors tauri-no-drag"
              >
                <Bot size={16} />
              </motion.button>
            </TooltipSimple>
          )}
          
          {onUsageClick && (
            <TooltipSimple content="Usage Dashboard" side="bottom">
              <motion.button
                onClick={onUsageClick}
                whileTap={{ scale: 0.97 }}
                transition={{ duration: 0.15 }}
                className="p-2 rounded-md hover:bg-accent hover:text-accent-foreground transition-colors tauri-no-drag"
              >
                <BarChart3 size={16} />
              </motion.button>
            </TooltipSimple>
          )}
        </div>

        {/* Visual separator */}
        <div className="w-px h-5 bg-border/50" />

        {/* Secondary actions group */}
        <div className="flex items-center gap-1">
          {onSettingsClick && (
            <TooltipSimple content="Settings" side="bottom">
              <motion.button
                onClick={onSettingsClick}
                whileTap={{ scale: 0.97 }}
                transition={{ duration: 0.15 }}
                className="p-2 rounded-md hover:bg-accent hover:text-accent-foreground transition-colors tauri-no-drag"
              >
                <Settings size={16} />
              </motion.button>
            </TooltipSimple>
          )}

          {/* Dropdown menu for additional options */}
          <div className="relative" ref={dropdownRef}>
            <TooltipSimple content="More options" side="bottom">
              <motion.button
                onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                whileTap={{ scale: 0.97 }}
                transition={{ duration: 0.15 }}
                className="p-2 rounded-md hover:bg-accent hover:text-accent-foreground transition-colors flex items-center gap-1"
              >
                <MoreVertical size={16} />
              </motion.button>
            </TooltipSimple>

            {isDropdownOpen && (
              <div className="absolute right-0 mt-2 w-48 bg-popover border border-border rounded-lg shadow-lg z-[250]">
                <div className="py-1">
                  {onClaudeClick && (
                    <button
                      onClick={() => {
                        onClaudeClick();
                        setIsDropdownOpen(false);
                      }}
                      className="w-full px-4 py-2 text-left text-sm hover:bg-accent hover:text-accent-foreground transition-colors flex items-center gap-3"
                    >
                      <FileText size={14} />
                      <span>CLAUDE.md</span>
                    </button>
                  )}
                  
                  {onMCPClick && (
                    <button
                      onClick={() => {
                        onMCPClick();
                        setIsDropdownOpen(false);
                      }}
                      className="w-full px-4 py-2 text-left text-sm hover:bg-accent hover:text-accent-foreground transition-colors flex items-center gap-3"
                    >
                      <Network size={14} />
                      <span>MCP Servers</span>
                    </button>
                  )}
                  
                  {onInfoClick && (
                    <button
                      onClick={() => {
                        onInfoClick();
                        setIsDropdownOpen(false);
                      }}
                      className="w-full px-4 py-2 text-left text-sm hover:bg-accent hover:text-accent-foreground transition-colors flex items-center gap-3"
                    >
                      <Info size={14} />
                      <span>About</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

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
