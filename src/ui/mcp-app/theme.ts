// Style variables of the MCP Apps protocol, filled from the app's own tokens so a view matches the chat around it.
// Every colour in the protocol is sent: a partial set could mix host text with a view's own background.

const TOKENS: Record<string, string> = {
  '--color-background-primary': '--bg-surface',
  '--color-background-secondary': '--surface-subtle',
  '--color-background-tertiary': '--surface-active',
  '--color-background-inverse': '--text-primary',
  '--color-background-info': '--info-soft',
  '--color-background-danger': '--danger-soft',
  '--color-background-success': '--success-soft',
  '--color-background-warning': '--warning-soft',
  '--color-background-disabled': '--surface-subtle',
  '--color-text-primary': '--text-primary',
  '--color-text-secondary': '--text-secondary',
  '--color-text-tertiary': '--text-muted',
  '--color-text-inverse': '--bg-surface',
  '--color-text-info': '--info',
  '--color-text-danger': '--danger',
  '--color-text-success': '--success',
  '--color-text-warning': '--warning',
  '--color-text-disabled': '--text-muted',
  '--color-text-ghost': '--text-muted',
  '--color-border-primary': '--border-strong',
  '--color-border-secondary': '--border-subtle',
  '--color-border-tertiary': '--border-divider',
  '--color-border-inverse': '--bg-surface',
  '--color-border-info': '--info',
  '--color-border-danger': '--danger',
  '--color-border-success': '--success',
  '--color-border-warning': '--warning',
  '--color-border-disabled': '--border-divider',
  '--color-ring-primary': '--focus-ring-color',
  '--color-ring-secondary': '--border-strong',
  '--color-ring-inverse': '--bg-surface',
  '--color-ring-info': '--info',
  '--color-ring-danger': '--danger',
  '--color-ring-success': '--success',
  '--color-ring-warning': '--warning',
  '--font-sans': '--font-sans',
  '--font-mono': '--font-mono',
  '--font-weight-normal': '--weight-regular',
  '--font-weight-medium': '--weight-medium',
  '--font-weight-semibold': '--weight-strong',
  '--font-text-xs-size': '--text-xs',
  '--font-text-sm-size': '--text-sm',
  '--font-text-md-size': '--text-base',
  '--font-text-lg-size': '--text-lg',
  '--font-heading-xs-size': '--text-sm',
  '--font-heading-sm-size': '--text-base',
  '--font-heading-md-size': '--text-lg',
  '--font-heading-lg-size': '--text-xl',
  '--font-heading-xl-size': '--text-2xl',
  '--font-heading-2xl-size': '--text-display',
  '--border-radius-xs': '--radius-xs',
  '--border-radius-sm': '--radius-sm',
  '--border-radius-md': '--radius-control',
  '--border-radius-lg': '--radius-md',
  '--border-radius-xl': '--radius-lg',
  '--border-radius-full': '--radius-pill',
  '--shadow-sm': '--shadow-xs',
  '--shadow-md': '--shadow-popover',
  '--shadow-lg': '--shadow-dialog',
};
for (const size of ['xs', 'sm', 'md', 'lg']) TOKENS[`--font-text-${size}-line-height`] = '--leading-normal';
for (const size of ['xs', 'sm', 'md', 'lg', 'xl', '2xl']) TOKENS[`--font-heading-${size}-line-height`] = '--leading-tight';

const FIXED: Record<string, string> = {
  '--color-background-ghost': 'transparent',
  '--color-border-ghost': 'transparent',
  '--border-width-regular': '1px',
};

/** Current values; the view cannot read the page's own variables, so they are resolved here. */
export function appStyleVariables(): Record<string, string> {
  if (typeof getComputedStyle !== 'function') return {};
  const styles = getComputedStyle(document.documentElement);
  const variables = { ...FIXED };
  for (const [name, token] of Object.entries(TOKENS)) {
    const value = styles.getPropertyValue(token).trim();
    if (value) variables[name] = value;
  }
  return variables;
}
