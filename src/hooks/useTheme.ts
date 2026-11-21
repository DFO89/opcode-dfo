import { useThemeContext } from '../contexts/ThemeContext';

/**
 * Hook to access and control the theme system
 * 
 * @returns {Object} Theme utilities and state
 * @returns {ThemeMode} theme - Current theme mode ('dark' | 'gray' | 'light' | 'custom')
 * @returns {CustomThemeColors} customColors - Custom theme color configuration
 * @returns {Function} setTheme - Function to change the theme mode
 * @returns {Function} setCustomColors - Live-applies custom color changes (committed after a short pause)
 * @returns {Function} applyColorPreset - Replaces all custom colors and switches to the custom theme
 * @returns {AppearanceSettings} appearance - Font family, base font size, chat width, message gap
 * @returns {Function} setAppearance - Live-applies appearance changes (committed after a short pause)
 * @returns {Function} resetToDefaults - Restores theme, custom colors, and appearance defaults
 * @returns {boolean} isLightTheme - True for the light theme or a light custom palette
 * @returns {boolean} isLoading - True until saved settings have been confirmed from storage
 *
 * CSS variables set on :root (inline on <html>):
 * - --font-sans: UI and chat font (code keeps --font-mono)
 * - --dfo-base-font-size: root font size, every rem in the app scales with it
 * - --dfo-chat-max-width: max width of the chat column ("100%" for full width)
 * - --dfo-message-gap: space between chat messages
 *
 * @example
 * const { theme, setTheme } = useTheme();
 *
 * // Change theme
 * await setTheme('light');
 *
 * // Update custom colors
 * await setCustomColors({ background: '#1f2125' });
 */
export const useTheme = () => {
  return useThemeContext();
};