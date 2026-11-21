import React, { createContext, useState, useContext, useCallback, useEffect, useMemo, useRef } from 'react';
import { TabPersistenceService } from '@/services/tabPersistence';
import { SessionPersistenceService } from '@/services/sessionPersistence';
import { api } from '@/lib/api';
import { buildProjectPathIndex, resolveRestoredProjectPath } from '@/lib/projectPaths';

export interface Tab {
  id: string;
  type: 'chat' | 'agent' | 'agents' | 'projects' | 'usage' | 'mcp' | 'settings' | 'claude-md' | 'claude-file' | 'agent-execution' | 'create-agent' | 'import-agent';
  title: string;
  sessionId?: string;  // for chat tabs
  sessionData?: any; // for chat tabs - stores full session object
  agentRunId?: string; // for agent tabs
  agentData?: any; // for agent-execution tabs
  claudeFileId?: string; // for claude-file tabs
  initialProjectPath?: string; // for chat tabs
  projectPath?: string; // for agent-execution tabs
  status: 'active' | 'idle' | 'running' | 'complete' | 'error';
  hasUnsavedChanges: boolean;
  order: number;
  icon?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One place the user has been: a chat (by session id, so it survives the tab
 * being closed or reused) or a view in a specific tab.
 */
export interface NavEntry {
  key: string;
  tabId: string;
  type: Tab['type'];
  title: string;
  sessionId?: string;
  sessionData?: any;
  initialProjectPath?: string;
}

interface TabContextType {
  tabs: Tab[];
  activeTabId: string | null;
  addTab: (tab: Omit<Tab, 'id' | 'order' | 'createdAt' | 'updatedAt'>) => string;
  removeTab: (id: string) => void;
  updateTab: (id: string, updates: Partial<Tab>) => void;
  setActiveTab: (id: string) => void;
  reorderTabs: (startIndex: number, endIndex: number) => void;
  getTabById: (id: string) => Tab | undefined;
  closeAllTabs: () => void;
  getTabsByType: (type: 'chat' | 'agent') => Tab[];
  /** True when goBack() has somewhere to go */
  canGoBack: boolean;
  /** Title of the place goBack() would return to */
  backTitle: string | null;
  /** Return to the previously active chat/tab/view */
  goBack: () => void;
  /** Drop a chat from the navigation history (e.g. after it was deleted) */
  forgetSessionInHistory: (sessionId: string) => void;
}

const TabContext = createContext<TabContextType | undefined>(undefined);

// const STORAGE_KEY = 'opcode_tabs'; // No longer needed - persistence disabled
const MAX_TABS = 20;
const MAX_HISTORY = 50;

/** Chats are keyed by session so "back" still works after their tab changed. */
const getLocationKey = (tab: Tab): string =>
  tab.type === 'chat' && tab.sessionId ? `chat:${tab.sessionId}` : `tab:${tab.id}:${tab.type}`;

const toNavEntry = (tab: Tab): NavEntry => {
  const isChat = tab.type === 'chat';
  return {
    key: getLocationKey(tab),
    tabId: tab.id,
    type: tab.type,
    title: tab.title,
    sessionId: isChat ? tab.sessionId : undefined,
    sessionData: isChat ? tab.sessionData : undefined,
    initialProjectPath: isChat ? tab.initialProjectPath : undefined,
  };
};

/** Session object for a chat whose tab is gone, from the entry or localStorage. */
const resolveEntrySession = (entry: NavEntry): any | null => {
  if (entry.sessionData) return entry.sessionData;
  if (!entry.sessionId) return null;
  const stored = SessionPersistenceService.loadSession(entry.sessionId);
  return stored ? SessionPersistenceService.createSessionFromRestoreData(stored) : null;
};

/** Can this history entry be shown again with the current tabs? */
const isEntryRestorable = (entry: NavEntry, tabs: Tab[]): boolean => {
  const tab = tabs.find(t => t.id === entry.tabId);
  if (tab && getLocationKey(tab) === entry.key) return true;
  if (entry.type === 'chat' && entry.sessionId) {
    if (tabs.some(t => t.type === 'chat' && t.sessionId === entry.sessionId)) return true;
    return tabs.length < MAX_TABS && resolveEntrySession(entry) !== null;
  }
  return false;
};

/** Most recent restorable entry before the current one. */
const findBackTarget = (history: NavEntry[], tabs: Tab[]): { index: number; entry: NavEntry } | null => {
  for (let i = history.length - 2; i >= 0; i--) {
    if (isEntryRestorable(history[i], tabs)) {
      return { index: i, entry: history[i] };
    }
  }
  return null;
};

export const TabProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  // Navigation history, most recent last. Each place appears once (MRU order).
  const [history, setHistory] = useState<NavEntry[]>([]);
  const isInitialized = useRef(false);
  const saveTimeoutRef = useRef<NodeJS.Timeout>();

  // Load tabs from storage on mount
  useEffect(() => {
    const loadTabs = async () => {
    if (isInitialized.current) return;
    isInitialized.current = true;

    // Migrate from old format if needed
    TabPersistenceService.migrateFromOldFormat();

    // Try to load saved tabs
    const { tabs: savedTabs, activeTabId: savedActiveTabId } = TabPersistenceService.loadTabs();
    
    if (savedTabs.length > 0) {
      // Persisted project paths may be stale (older builds could save a wrongly
      // reconstructed path). Re-resolve them from the backend, but only when
      // there is a chat tab to restore, and with a single listing call.
      let currentPaths: ReadonlyMap<string, string> = new Map();
      if (savedTabs.some((tab) => tab.type === 'chat' && tab.sessionId)) {
        try {
          currentPaths = buildProjectPathIndex(await api.listProjects());
        } catch (error) {
          console.warn('Could not refresh project paths, using saved ones:', error);
        }
      }

      // For chat tabs, restore session data
      const restoredTabs = await Promise.all(savedTabs.map(async (tab) => {
        if (tab.type === 'chat' && tab.sessionId) {
          // Check if session can be restored
          const storedData = SessionPersistenceService.loadSession(tab.sessionId);
          if (storedData) {
            const projectPath = resolveRestoredProjectPath(
              storedData.projectPath,
              storedData.projectId,
              currentPaths
            );
            const sessionData = { ...storedData, projectPath };
            if (projectPath !== storedData.projectPath) {
              // Repair the saved record so the stale path is not reused next time
              SessionPersistenceService.saveSession(
                storedData.sessionId,
                storedData.projectId,
                projectPath,
                storedData.lastMessageCount,
                storedData.scrollPosition
              );
            }
            // Create a Session object for the tab
            const session = SessionPersistenceService.createSessionFromRestoreData(sessionData);
            return {
              ...tab,
              sessionData: session,
              initialProjectPath: sessionData.projectPath
            };
          }
        }
        return tab;
      }));
      
      setTabs(restoredTabs);
      setActiveTabId(savedActiveTabId);
    } else {
      // Create default projects tab if no saved tabs
      const defaultTab: Tab = {
        id: generateTabId(),
        type: 'projects',
        title: 'Projects',
        status: 'idle',
        hasUnsavedChanges: false,
        order: 0,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      setTabs([defaultTab]);
      setActiveTabId(defaultTab.id);
    }
    };
    
    loadTabs();
  }, []);

  // Save tabs to localStorage with debounce
  useEffect(() => {
    // Don't save if not initialized
    if (!isInitialized.current) return;
    
    // Clear existing timeout
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }

    // Debounce saving to avoid excessive writes
    saveTimeoutRef.current = setTimeout(() => {
      TabPersistenceService.saveTabs(tabs, activeTabId);
    }, 500); // Wait 500ms after last change before saving

    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [tabs, activeTabId]);

  // Save tabs immediately when window is about to close
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (isInitialized.current && tabs.length > 0) {
        TabPersistenceService.saveTabs(tabs, activeTabId);
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      // Save one final time when component unmounts
      if (isInitialized.current && tabs.length > 0) {
        TabPersistenceService.saveTabs(tabs, activeTabId);
      }
    };
  }, [tabs, activeTabId]);

  const generateTabId = () => {
    return `tab-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  };

  // Record navigation: every change of the active place goes on the history.
  const activeTabForHistory = activeTabId ? tabs.find(tab => tab.id === activeTabId) : undefined;
  const activeLocationKey = activeTabForHistory ? getLocationKey(activeTabForHistory) : null;
  useEffect(() => {
    if (!activeTabForHistory) return;
    const entry = toNavEntry(activeTabForHistory);
    setHistory(prev => {
      const top = prev[prev.length - 1];
      if (top && top.key === entry.key) {
        // Same place: just refresh the snapshot (title, session data, tab id)
        if (
          top.tabId === entry.tabId &&
          top.title === entry.title &&
          top.sessionData === entry.sessionData &&
          top.initialProjectPath === entry.initialProjectPath
        ) {
          return prev;
        }
        return [...prev.slice(0, -1), entry];
      }
      let base = prev;
      // A new chat that just got its session id is still the same place
      if (top && top.tabId === entry.tabId && top.type === 'chat' && !top.sessionId && entry.type === 'chat') {
        base = prev.slice(0, -1);
      }
      const next = [...base.filter(e => e.key !== entry.key), entry];
      return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeLocationKey,
    activeTabForHistory?.title,
    activeTabForHistory?.sessionData,
    activeTabForHistory?.initialProjectPath,
  ]);

  const backTarget = useMemo(() => findBackTarget(history, tabs), [history, tabs]);

  const goBack = useCallback(() => {
    const target = findBackTarget(history, tabs);
    if (!target) return;
    const { index, entry } = target;

    let destinationId: string | null = null;
    const sameTab = tabs.find(t => t.id === entry.tabId);
    if (sameTab && getLocationKey(sameTab) === entry.key) {
      destinationId = sameTab.id;
    } else if (entry.type === 'chat' && entry.sessionId) {
      const openTab = tabs.find(t => t.type === 'chat' && t.sessionId === entry.sessionId);
      if (openTab) {
        destinationId = openTab.id;
      } else {
        // The chat's tab was closed or reused: reopen it in a new tab
        const sessionData = resolveEntrySession(entry);
        if (sessionData && tabs.length < MAX_TABS) {
          const now = new Date();
          const reopened: Tab = {
            id: generateTabId(),
            type: 'chat',
            title: entry.title,
            sessionId: entry.sessionId,
            sessionData,
            initialProjectPath: entry.initialProjectPath || sessionData.project_path,
            status: 'idle',
            hasUnsavedChanges: false,
            order: tabs.length,
            icon: 'message-square',
            createdAt: now,
            updatedAt: now,
          };
          setTabs(prev => [...prev, reopened]);
          destinationId = reopened.id;
        }
      }
    }

    if (!destinationId) return;
    // Drop the places after the target (browser-style back, no forward)
    setHistory(prev => prev.slice(0, index + 1));
    setActiveTabId(destinationId);
  }, [history, tabs]);

  const forgetSessionInHistory = useCallback((sessionId: string) => {
    setHistory(prev => prev.filter(e => e.sessionId !== sessionId));
  }, []);

  const addTab = useCallback((tabData: Omit<Tab, 'id' | 'order' | 'createdAt' | 'updatedAt'>): string => {
    if (tabs.length >= MAX_TABS) {
      throw new Error(`Maximum number of tabs (${MAX_TABS}) reached`);
    }

    const newTab: Tab = {
      ...tabData,
      id: generateTabId(),
      order: tabs.length,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    setTabs(prevTabs => [...prevTabs, newTab]);
    setActiveTabId(newTab.id);
    return newTab.id;
  }, [tabs.length]);

  const removeTab = useCallback((id: string) => {
    // Views in a closed tab are gone; chats stay so "back" can reopen them
    setHistory(prev => prev.filter(e => e.tabId !== id || (e.type === 'chat' && !!e.sessionId)));
    setTabs(prevTabs => {
      const filteredTabs = prevTabs.filter(tab => tab.id !== id);
      
      // Reorder remaining tabs
      const reorderedTabs = filteredTabs.map((tab, index) => ({
        ...tab,
        order: index
      }));

      // Update active tab if necessary
      if (activeTabId === id && reorderedTabs.length > 0) {
        const removedTabIndex = prevTabs.findIndex(tab => tab.id === id);
        const newActiveIndex = Math.min(removedTabIndex, reorderedTabs.length - 1);
        setActiveTabId(reorderedTabs[newActiveIndex].id);
      } else if (reorderedTabs.length === 0) {
        setActiveTabId(null);
      }

      return reorderedTabs;
    });
  }, [activeTabId]);

  const updateTab = useCallback((id: string, updates: Partial<Tab>) => {
    setTabs(prevTabs => 
      prevTabs.map(tab => 
        tab.id === id 
          ? { ...tab, ...updates, updatedAt: new Date() }
          : tab
      )
    );
  }, []);

  const setActiveTab = useCallback((id: string) => {
    if (tabs.find(tab => tab.id === id)) {
      setActiveTabId(id);
    }
  }, [tabs]);

  const reorderTabs = useCallback((startIndex: number, endIndex: number) => {
    setTabs(prevTabs => {
      const newTabs = [...prevTabs];
      const [removed] = newTabs.splice(startIndex, 1);
      newTabs.splice(endIndex, 0, removed);
      
      // Update order property
      return newTabs.map((tab, index) => ({
        ...tab,
        order: index
      }));
    });
  }, []);

  const getTabById = useCallback((id: string): Tab | undefined => {
    return tabs.find(tab => tab.id === id);
  }, [tabs]);

  const closeAllTabs = useCallback(() => {
    setTabs([]);
    setActiveTabId(null);
    setHistory([]);
    TabPersistenceService.clearTabs();
  }, []);

  const getTabsByType = useCallback((type: 'chat' | 'agent'): Tab[] => {
    return tabs.filter(tab => tab.type === type);
  }, [tabs]);

  const value: TabContextType = {
    tabs,
    activeTabId,
    addTab,
    removeTab,
    updateTab,
    setActiveTab,
    reorderTabs,
    getTabById,
    closeAllTabs,
    getTabsByType,
    canGoBack: backTarget !== null,
    backTitle: backTarget ? backTarget.entry.title : null,
    goBack,
    forgetSessionInHistory
  };

  return (
    <TabContext.Provider value={value}>
      {children}
    </TabContext.Provider>
  );
};

export const useTabContext = () => {
  const context = useContext(TabContext);
  if (!context) {
    throw new Error('useTabContext must be used within a TabProvider');
  }
  return context;
};
