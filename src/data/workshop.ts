/*
 * Work that has no page of its own yet: client builds and side projects,
 * read from the projects folder (first commit, or the folder's birth date).
 * The graph shows a title and a date for each, nothing more.
 *
 * kind: a project cover flavour (src/lib/covers.ts).
 */
export interface WorkshopItem {
  id: string;
  title: string;
  /** YYYY-MM-DD */
  date: string;
  lane: 'clients' | 'products';
  kind: 'tool' | 'experiment' | 'mobile-app' | 'shopify-app' | 'game';
}

export const WORKSHOP: WorkshopItem[] = [
  /* ————— client work ————— */
  { id: 'ufd-primo', title: 'Primo CMS for a philosophy society', date: '2020-07-15', lane: 'clients', kind: 'tool' },
  { id: 'digifist', title: 'Digifist', date: '2023-04-17', lane: 'clients', kind: 'shopify-app' },
  { id: 'rentistanbul', title: 'RentIstanbul', date: '2023-06-23', lane: 'clients', kind: 'tool' },
  { id: 'tarsan', title: 'Tarsan', date: '2023-11-25', lane: 'clients', kind: 'tool' },
  { id: 'istanbul-property', title: 'Istanbul Property', date: '2023-12-21', lane: 'clients', kind: 'tool' },
  { id: 'foxsell', title: 'Foxsell', date: '2024-02-21', lane: 'clients', kind: 'shopify-app' },
  { id: 'ikk', title: 'IKK', date: '2024-04-29', lane: 'clients', kind: 'tool' },
  { id: 'skyturk', title: 'SkyTurk Property', date: '2024-05-07', lane: 'clients', kind: 'tool' },
  { id: 'ufd-site', title: 'Uygulamalı Felsefe Derneği', date: '2024-07-19', lane: 'clients', kind: 'tool' },
  { id: 'petek-koleji', title: 'Petek Koleji website', date: '2024-08-21', lane: 'clients', kind: 'tool' },
  { id: 'sektor-kargo', title: 'Sektör Kargo', date: '2024-12-30', lane: 'clients', kind: 'tool' },
  { id: 'sektor-yz', title: 'Sektör YZ', date: '2025-01-27', lane: 'clients', kind: 'tool' },
  { id: 'crafty-flora', title: 'Crafty Flora', date: '2025-05-09', lane: 'clients', kind: 'shopify-app' },
  { id: 'utu', title: 'UTU app', date: '2025-10-22', lane: 'clients', kind: 'mobile-app' },
  { id: 'nanox', title: 'Nanox Kimya', date: '2025-11-07', lane: 'clients', kind: 'tool' },
  { id: 'booking', title: 'Booking system', date: '2025-11-14', lane: 'clients', kind: 'tool' },
  { id: 'sigortahub', title: 'SigortaHub', date: '2025-12-18', lane: 'clients', kind: 'tool' },
  { id: 'italiasat', title: 'ItaliaSAT agents', date: '2026-01-06', lane: 'clients', kind: 'tool' },
  { id: 'gengage', title: 'Gengage assistant widgets', date: '2026-03-03', lane: 'clients', kind: 'tool' },
  { id: 'yenipak', title: 'Yenipak', date: '2026-03-25', lane: 'clients', kind: 'tool' },
  { id: 'tapu', title: 'Rental management', date: '2026-03-31', lane: 'clients', kind: 'tool' },
  { id: 'ozel-turizm', title: 'Özel Turizm app', date: '2026-06-07', lane: 'clients', kind: 'mobile-app' },
  { id: 'school-bus', title: 'School bus tracking', date: '2026-07-22', lane: 'clients', kind: 'mobile-app' },
  { id: 'veloxservi', title: 'Veloxservi', date: '2026-09-29', lane: 'clients', kind: 'tool' },

  /* ————— side projects and tools ————— */
  { id: 'neutralino-svelte', title: 'Neutralino + Svelte template', date: '2020-01-25', lane: 'products', kind: 'tool' },
  { id: 'svelte-monaco', title: 'Svelte Monaco editor', date: '2021-03-24', lane: 'products', kind: 'tool' },
  { id: 'liquivelte', title: 'Liquivelte', date: '2021-05-01', lane: 'products', kind: 'shopify-app' },
  { id: 'tei-xml', title: 'TEI XML to HTML', date: '2021-11-19', lane: 'products', kind: 'tool' },
  { id: 'straightforward-state', title: 'Straightforward State', date: '2022-03-20', lane: 'products', kind: 'tool' },
  { id: 'barcode-pwa', title: 'Barcode terminal PWA', date: '2022-05-25', lane: 'products', kind: 'mobile-app' },
  { id: 'amazon-scraper', title: 'Amazon product scraper', date: '2023-01-18', lane: 'products', kind: 'tool' },
  { id: 'toc-master', title: 'TOC Master', date: '2023-04-11', lane: 'products', kind: 'shopify-app' },
  { id: 'youtube-comments', title: 'YouTube live comments', date: '2023-07-24', lane: 'products', kind: 'experiment' },
  { id: 'deep-turkish-comments', title: 'Deep Turkish stream app', date: '2023-08-04', lane: 'products', kind: 'experiment' },
  { id: 'homeserver', title: 'Home server', date: '2023-11-19', lane: 'products', kind: 'experiment' },
  { id: 'ideogram', title: 'Ideogram wrapper', date: '2024-05-10', lane: 'products', kind: 'tool' },
  { id: 'falai', title: 'fal.ai playground', date: '2024-06-21', lane: 'products', kind: 'experiment' },
  { id: 'caprover-manager', title: 'CapRover manager', date: '2024-07-17', lane: 'products', kind: 'tool' },
  { id: 'svelte-builder', title: 'Svelte page builder', date: '2024-07-19', lane: 'products', kind: 'tool' },
  { id: 'deep-turkish-news', title: 'Deep Turkish News', date: '2024-08-02', lane: 'products', kind: 'experiment' },
  { id: 'metadata-redirector', title: 'Metadata redirector', date: '2025-01-03', lane: 'products', kind: 'tool' },
  { id: 'koofr-s3', title: 'Koofr S3 bridge', date: '2025-04-05', lane: 'products', kind: 'tool' },
  { id: 'fabric-svelte', title: 'fabric-svelte', date: '2025-04-10', lane: 'products', kind: 'tool' },
  { id: 'zotero', title: 'Zotero translators', date: '2025-04-13', lane: 'products', kind: 'tool' },
  { id: 'teslabot', title: 'TeslaBot', date: '2025-07-23', lane: 'products', kind: 'experiment' },
  { id: 'smarttoc', title: 'SmartTOC', date: '2025-09-26', lane: 'products', kind: 'shopify-app' },
  { id: 'json-schema-fixer', title: 'JSON Schema fixer for MCP', date: '2025-11-12', lane: 'products', kind: 'tool' },
  { id: 'pdf-to-png', title: 'PDF to PNG for Mac', date: '2025-11-22', lane: 'products', kind: 'tool' },
  { id: 'projects-directory', title: 'My projects directory', date: '2025-12-06', lane: 'products', kind: 'tool' },
  { id: 'toc-style-scraper', title: 'TOC style scraper', date: '2025-12-09', lane: 'products', kind: 'tool' },
  { id: 'invoice', title: 'Invoice generator', date: '2025-12-12', lane: 'products', kind: 'tool' },
  { id: 'a2ui', title: 'Agent-to-Viz', date: '2025-12-29', lane: 'products', kind: 'experiment' },
  { id: 'dtn3', title: 'Deep Turkish News v3', date: '2026-01-07', lane: 'products', kind: 'experiment' },
  { id: 'datinglite', title: 'DatingLite', date: '2026-01-20', lane: 'products', kind: 'mobile-app' },
  { id: 'gpu-tester', title: 'Puppeteer GPU tester', date: '2026-01-31', lane: 'products', kind: 'tool' },
  { id: 'convexer', title: 'Convexer', date: '2026-02-09', lane: 'products', kind: 'tool' },
  { id: 'control-plane', title: 'Platform control plane', date: '2026-03-07', lane: 'products', kind: 'tool' },
  { id: 'finder-open-in', title: 'Finder "Open in"', date: '2026-03-16', lane: 'products', kind: 'tool' },
  { id: 'koldcoffee', title: 'KoldCoffee', date: '2026-06-09', lane: 'products', kind: 'mobile-app' },
  { id: 'dsh-admin', title: 'Harness admin app', date: '2026-06-10', lane: 'products', kind: 'tool' },
  { id: 'finetuning', title: 'Fine-tuning runs', date: '2026-07-08', lane: 'products', kind: 'experiment' },
  { id: 'cascadelite', title: 'CascadeLite', date: '2026-07-14', lane: 'products', kind: 'tool' },
  { id: 'gesturesynth', title: 'GestureSynth', date: '2026-08-04', lane: 'products', kind: 'experiment' },
  { id: 'boardrush', title: 'BoardRush', date: '2026-08-23', lane: 'products', kind: 'game' },
  { id: 'shipfit', title: 'ShipFit', date: '2026-09-07', lane: 'products', kind: 'tool' },
  { id: 'jevlang', title: 'JevLang', date: '2026-09-17', lane: 'products', kind: 'experiment' },
  { id: 'ptech', title: 'PTech portal', date: '2026-10-15', lane: 'products', kind: 'tool' },
  { id: 'robovac', title: 'Robovac', date: '2026-10-27', lane: 'products', kind: 'experiment' },
  { id: 'teabot', title: 'Teabot', date: '2026-10-27', lane: 'products', kind: 'experiment' },
  { id: 'shower-mixer', title: 'Shower mixer', date: '2026-11-20', lane: 'products', kind: 'experiment' },
  { id: 'tutorapp', title: 'Tutor app', date: '2026-11-28', lane: 'products', kind: 'mobile-app' },
];
