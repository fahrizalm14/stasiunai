// Shared layout for settings pages: a titled section whose rows sit in one card.

/**
 * Titled group of settings rendered as one calm card.
 */
export function settingsSection(heading: string, description: string, ...children: HTMLElement[]): HTMLElement {
  return createSettingsSection(heading, description, ...children).section;
}

export function createSettingsSection(heading: string, description = '', ...children: HTMLElement[]) {
  const section = document.createElement('section');
  section.className = 'settings-section';
  const head = document.createElement('div');
  head.className = 'settings-section-head';
  const titleEl = document.createElement('h3');
  titleEl.className = 'settings-section-title';
  titleEl.textContent = heading;
  head.append(titleEl);
  if (description) {
    const desc = document.createElement('p');
    desc.className = 'settings-section-desc';
    desc.textContent = description;
    head.appendChild(desc);
  }
  const card = document.createElement('div');
  card.className = 'ui-card settings-card';
  card.append(...children);
  section.append(head, card);
  return { section, card };
}
