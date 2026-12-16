export interface RuleGuide {
  ruleId: string;
  summary: string;
  whyItMatters: string;
  fixPattern: string;
  verifyStep: string;
  contextNote?: string;
}

export interface ManualCheckItem {
  id: string;
  title: string;
  howToCheck: string;
}

export const CURATED_GUIDANCE: Readonly<Record<string, RuleGuide>> = {
  'image-alt': {
    ruleId: 'image-alt',
    summary: 'Images must provide alternative text or be marked decorative.',
    whyItMatters: 'Screen readers announce alt text in place of visual images.',
    fixPattern: 'Add concise alt="..." describing the image purpose, or alt="" for purely decorative images.',
    verifyStep: 'Inspect the <img> element and confirm alt describes function/content or is empty if decorative.',
    contextNote: 'Correct alt text depends on surrounding context; never auto-fill with filenames.',
  },
  label: {
    ruleId: 'label',
    summary: 'Every form input must have an associated accessible label.',
    whyItMatters: 'Assistive technology users need to know what data each input expects.',
    fixPattern: 'Connect <label for="field-id"> to <input id="field-id">, or wrap the input inside <label>.',
    verifyStep: 'Click the visible label text and confirm focus moves into the input.',
  },
  'button-name': {
    ruleId: 'button-name',
    summary: 'Buttons must have discernible text.',
    whyItMatters: 'Icon-only buttons without names are announced only as "button".',
    fixPattern: 'Add visible text, an aria-label="Close dialog", or visually hidden text inside the <button>.',
    verifyStep: 'Check the Accessibility Inspector to confirm the button has a clear computed name.',
  },
  'link-name': {
    ruleId: 'link-name',
    summary: 'Links must have discernible text describing their destination.',
    whyItMatters: 'Screen reader users often navigate by a list of links out of surrounding context.',
    fixPattern: 'Provide descriptive link text (or aria-label on icon links) instead of empty links or "click here".',
    verifyStep: 'Read the link text alone and verify its destination is clear.',
  },
  'color-contrast': {
    ruleId: 'color-contrast',
    summary: 'Text must have sufficient contrast against its background.',
    whyItMatters: 'Low-contrast text is hard to read for users with low vision or color-vision deficiency.',
    fixPattern: 'Adjust text or background color to meet at least 4.5:1 for normal text (3:1 for large text).',
    verifyStep: 'Re-run the scan with full stylesheets loaded and inspect computed contrast in DevTools.',
    contextNote: 'If external CSS/fonts were blocked during the scan, verify contrast with real styles.',
  },
  'html-has-lang': {
    ruleId: 'html-has-lang',
    summary: 'The <html> element must declare a valid language attribute.',
    whyItMatters: 'Screen readers use lang to choose the right pronunciation voice.',
    fixPattern: 'Add a valid BCP 47 tag such as <html lang="en"> on the root element.',
    verifyStep: 'Inspect <html> in the DOM and confirm lang matches the primary page language.',
  },
  'document-title': {
    ruleId: 'document-title',
    summary: 'Every HTML page must have a non-empty <title>.',
    whyItMatters: 'Page titles are the first thing announced when switching tabs or loading a page.',
    fixPattern: 'Add a unique, descriptive <title> inside <head>.',
    verifyStep: 'Confirm the browser tab shows a clear page-specific title.',
  },
  'heading-order': {
    ruleId: 'heading-order',
    summary: 'Heading levels should increase sequentially without skipping levels.',
    whyItMatters: 'Screen reader users rely on heading hierarchy to skim page structure.',
    fixPattern: 'Use <h1> through <h6> in logical order; style heading size with CSS rather than skipping levels.',
    verifyStep: 'Outline all headings on the page and check that no level is skipped arbitrarily.',
  },
  'landmark-one-main': {
    ruleId: 'landmark-one-main',
    summary: 'Pages should have one primary <main> landmark.',
    whyItMatters: 'Landmarks let keyboard and screen reader users jump directly to primary content.',
    fixPattern: 'Wrap the primary page content in a single <main> element.',
    verifyStep: 'Verify there is one visible <main> landmark per page.',
  },
  region: {
    ruleId: 'region',
    summary: 'All page content should live inside semantic landmarks.',
    whyItMatters: 'Content outside landmarks can be missed when navigating by regions.',
    fixPattern: 'Place content inside <header>, <nav>, <main>, <aside>, or <footer>.',
    verifyStep: 'Check that no stray top-level sections sit outside landmark elements.',
  },
  'frame-title': {
    ruleId: 'frame-title',
    summary: 'Embedded <iframe> elements must have a descriptive title attribute.',
    whyItMatters: 'Assistive technologies announce iframe titles so users know what is embedded.',
    fixPattern: 'Add title="Map of office location" (or similar) to each non-decorative <iframe>.',
    verifyStep: 'Inspect every <iframe> and confirm a meaningful title attribute exists.',
  },
  'aria-valid-attr-value': {
    ruleId: 'aria-valid-attr-value',
    summary: 'ARIA attributes must use valid values and point to existing IDs.',
    whyItMatters: 'Broken ARIA references (like aria-labelledby pointing to a missing id) silently fail.',
    fixPattern: 'Verify spelling, allowed token values, and that referenced IDs exist in the DOM.',
    verifyStep: 'Check the element in the Accessibility tree to confirm the intended role/name/state.',
  },
};

export const MANUAL_REVIEW_CHECKLIST: readonly ManualCheckItem[] = [
  {
    id: 'keyboard-navigation',
    title: 'Keyboard-only navigation',
    howToCheck: 'Tab and Shift+Tab through all interactive controls without a mouse; confirm no keyboard traps.',
  },
  {
    id: 'focus-visibility',
    title: 'Visible, logical focus order',
    howToCheck: 'Confirm every focused link, button, and input has a clear visible focus indicator in reading order.',
  },
  {
    id: 'focus-not-obscured',
    title: 'Focus not obscured by overlays',
    howToCheck: 'Verify sticky headers, banners, or dialogs do not hide the currently focused element.',
  },
  {
    id: 'meaningful-names',
    title: 'Meaningful link and control names in context',
    howToCheck: 'Confirm buttons and links make sense when read aloud without relying on surrounding layout.',
  },
  {
    id: 'form-errors',
    title: 'Form error identification and recovery',
    howToCheck: 'Submit invalid form input and verify errors are clearly described and linked to the offending field.',
  },
  {
    id: 'alt-text-meaning',
    title: 'Meaningful alternative text',
    howToCheck: 'Verify non-decorative images have accurate alt text and decorative images use empty alt="".',
  },
  {
    id: 'media-alternatives',
    title: 'Captions and alternatives for media',
    howToCheck: 'Check that audio/video content provides accurate captions or transcripts where applicable.',
  },
  {
    id: 'dynamic-announcements',
    title: 'State changes announced to assistive tech',
    howToCheck: 'Test menus, accordions, alerts, and dialogs to ensure state updates are announced.',
  },
];

export function getGuidanceForRule(ruleId: string): RuleGuide | null {
  return Object.hasOwn(CURATED_GUIDANCE, ruleId) ? CURATED_GUIDANCE[ruleId]! : null;
}
