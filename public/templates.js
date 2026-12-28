"use strict";
/* Visual website templates, color themes, prompt builder & beginner coding guide data. */

window.AA_WEBSITE_THEMES = [
  { id: "blue-gold", name: "Blue & Yellow", primary: "#1d4ed8", accent: "#facc15", bg: "#f8fafc", text: "#0f172a" },
  { id: "forest", name: "Forest Green", primary: "#166534", accent: "#86efac", bg: "#f6faf7", text: "#14261c" },
  { id: "coral", name: "Sunset Coral", primary: "#e11d48", accent: "#fdba74", bg: "#fff8f6", text: "#1f171a" },
  { id: "purple", name: "Royal Purple", primary: "#6d28d9", accent: "#c4b5fd", bg: "#f9f7ff", text: "#1e1b2e" },
  { id: "minimal", name: "Clean Slate", primary: "#0f172a", accent: "#38bdf8", bg: "#ffffff", text: "#0f172a" },
  { id: "espresso", name: "Warm Coffee", primary: "#78350f", accent: "#fcd34d", bg: "#fdfaf5", text: "#291d14" },
];

window.AA_ALL_PAGES = [
  { id: "Home", label: "Home" },
  { id: "About", label: "About" },
  { id: "Blog", label: "Blog / News" },
  { id: "Services", label: "Services / Menu" },
  { id: "Shop", label: "Products / Shop" },
  { id: "Gallery", label: "Gallery / Work" },
  { id: "FAQ", label: "FAQ" },
  { id: "Contact", label: "Contact Form" },
];

function aaMockupStyle(theme) {
  return `--mp:${theme.primary};--ma:${theme.accent};--mb:${theme.bg};--mt:${theme.text};`;
}

function aaRenderWebsiteMockup(templateId, theme) {
  const s = aaMockupStyle(theme);
  const nav = `<div class="mk-nav"><span class="mk-logo"></span><span class="mk-links"><i></i><i></i><i></i></span></div>`;
  if (templateId === "blog") {
    return `<div class="mk-frame" style="${s}">${nav}
      <div class="mk-hero mk-split">
        <div class="mk-hero-copy"><span class="mk-pill"></span><b class="mk-h"></b><i class="mk-l"></i><span class="mk-btn"></span></div>
        <div class="mk-img mk-accent-box"></div>
      </div>
      <div class="mk-grid-3">
        <div class="mk-card"><div class="mk-thumb"></div><i class="mk-l"></i><i class="mk-ls"></i></div>
        <div class="mk-card"><div class="mk-thumb t2"></div><i class="mk-l"></i><i class="mk-ls"></i></div>
        <div class="mk-card"><div class="mk-thumb t3"></div><i class="mk-l"></i><i class="mk-ls"></i></div>
      </div>
    </div>`;
  }
  if (templateId === "business") {
    return `<div class="mk-frame" style="${s}">${nav}
      <div class="mk-hero mk-banner">
        <b class="mk-h mk-hw"></b><i class="mk-l mk-lw"></i><span class="mk-btn"></span>
      </div>
      <div class="mk-grid-3">
        <div class="mk-card"><span class="mk-dot-ico"></span><i class="mk-l"></i><i class="mk-ls"></i></div>
        <div class="mk-card"><span class="mk-dot-ico"></span><i class="mk-l"></i><i class="mk-ls"></i></div>
        <div class="mk-card"><span class="mk-dot-ico"></span><i class="mk-l"></i><i class="mk-ls"></i></div>
      </div>
      <div class="mk-strip"></div>
    </div>`;
  }
  if (templateId === "store") {
    return `<div class="mk-frame" style="${s}">${nav}
      <div class="mk-hero mk-slim"><b class="mk-h"></b><span class="mk-btn"></span></div>
      <div class="mk-grid-4">
        <div class="mk-card"><div class="mk-thumb"></div><i class="mk-ls"></i><span class="mk-price"></span></div>
        <div class="mk-card"><div class="mk-thumb t2"></div><i class="mk-ls"></i><span class="mk-price"></span></div>
        <div class="mk-card"><div class="mk-thumb t3"></div><i class="mk-ls"></i><span class="mk-price"></span></div>
        <div class="mk-card"><div class="mk-thumb"></div><i class="mk-ls"></i><span class="mk-price"></span></div>
      </div>
    </div>`;
  }
  if (templateId === "portfolio") {
    return `<div class="mk-frame" style="${s}">${nav}
      <div class="mk-hero mk-center"><span class="mk-avatar"></span><b class="mk-h"></b><i class="mk-l"></i></div>
      <div class="mk-grid-2">
        <div class="mk-img mk-tall"></div>
        <div class="mk-img mk-tall t2"></div>
      </div>
    </div>`;
  }
  if (templateId === "booking") {
    return `<div class="mk-frame" style="${s}">${nav}
      <div class="mk-hero mk-banner"><b class="mk-h mk-hw"></b><span class="mk-btn"></span></div>
      <div class="mk-split-body">
        <div class="mk-list">
          <div class="mk-li"><i></i><span></span></div>
          <div class="mk-li"><i></i><span></span></div>
          <div class="mk-li"><i></i><span></span></div>
        </div>
        <div class="mk-form-box"><i class="mk-in"></i><i class="mk-in"></i><span class="mk-btn"></span></div>
      </div>
    </div>`;
  }
  return `<div class="mk-frame" style="${s}">${nav}
    <div class="mk-hero mk-center">
      <span class="mk-pill"></span><b class="mk-h"></b><i class="mk-l"></i>
      <div class="mk-inline-form"><i class="mk-in"></i><span class="mk-btn"></span></div>
    </div>
    <div class="mk-grid-3">
      <div class="mk-card"><span class="mk-dot-ico"></span><i class="mk-ls"></i></div>
      <div class="mk-card"><span class="mk-dot-ico"></span><i class="mk-ls"></i></div>
      <div class="mk-card"><span class="mk-dot-ico"></span><i class="mk-ls"></i></div>
    </div>
  </div>`;
}

window.AA_WEBSITE_TEMPLATES = [
  {
    id: "blog",
    name: "Blog & Articles",
    icon: "📰",
    tagline: "Featured story, article grid, categories, About & Contact pages.",
    bestFor: "Personal blogs, news, guides & SEO",
    defaultPages: ["Home", "Blog", "About", "Contact"],
    extraPlaceholder: "e.g. Add a search box for posts, reading time labels, and a newsletter signup.",
    layoutInstructions:
      "Design a welcoming blog website with a featured hero post, a clean 3-column grid of readable articles, category filter pills, an article reader view or dedicated post pages, SEO title/meta/OpenGraph tags on every page, and a newsletter signup form.",
  },
  {
    id: "business",
    name: "Small Business",
    icon: "🏢",
    tagline: "Strong headline, services cards, customer reviews & contact form.",
    bestFor: "Local services, agencies & studios",
    defaultPages: ["Home", "Services", "About", "FAQ", "Contact"],
    extraPlaceholder: "e.g. Mention we offer free quotes, phone number, and business hours.",
    layoutInstructions:
      "Design a trustworthy small business website with a bold hero banner and call-to-action button, a 3-column Services section with crisp icons, a testimonials/reviews section, a clear FAQ accordion, business hours, and a working Contact form with confirmation message.",
  },
  {
    id: "store",
    name: "Online Shop",
    icon: "🛍️",
    tagline: "Product cards with prices, category filters & working shopping cart.",
    bestFor: "Boutiques, digital goods & catalogs",
    defaultPages: ["Home", "Shop", "About", "FAQ", "Contact"],
    extraPlaceholder: "e.g. Selling handmade candles with categories like Floral, Woodsy, and Gift Sets.",
    layoutInstructions:
      "Design a clean online shop website with a featured banner, category filter buttons, a responsive product grid with cards, prices, and Add to Cart buttons, a working slide-out shopping cart that totals items and saves to localStorage, and a simple checkout confirmation demo.",
  },
  {
    id: "portfolio",
    name: "Portfolio & Showcase",
    icon: "🎨",
    tagline: "Personal intro, visual project gallery, skills & inquiry form.",
    bestFor: "Creators, freelancers & photographers",
    defaultPages: ["Home", "Gallery", "About", "Contact"],
    extraPlaceholder: "e.g. Showcase photography projects with a lightbox preview when clicked.",
    layoutInstructions:
      "Design a crisp portfolio website with a memorable personal intro, a filterable project gallery grid where clicking any project opens a detailed preview modal, a skills/experience summary, and a friendly Contact/Inquiry form.",
  },
  {
    id: "booking",
    name: "Booking & Menu",
    icon: "🍽️",
    tagline: "Menu or service list with prices, opening hours & booking form.",
    bestFor: "Cafes, salons, trainers & events",
    defaultPages: ["Home", "Services", "About", "Contact"],
    extraPlaceholder: "e.g. A cozy neighborhood cafe with breakfast menu and table booking.",
    layoutInstructions:
      "Design an inviting website with a hero banner and Book Now button, a well-organized menu/service list with categories and prices, opening hours and location details, and a working booking/reservation form that validates inputs and shows a confirmation card.",
  },
  {
    id: "landing",
    name: "Idea Launch Page",
    icon: "🚀",
    tagline: "Focused headline, key benefits & waitlist email signup form.",
    bestFor: "New ideas, newsletters & product launches",
    defaultPages: ["Home", "FAQ", "Contact"],
    extraPlaceholder: "e.g. Launching a simple weekly meal planner app for busy families.",
    layoutInstructions:
      "Design a high-clarity launch landing page with a punchy headline and short plain-English explanation, a working email waitlist/signup form saved in localStorage with a friendly thank-you message, 3 key benefit cards, a quick FAQ section, and a clean footer.",
  },
];

window.AA_RENDER_WEBSITE_MOCKUP = aaRenderWebsiteMockup;

window.AA_BUILD_TEMPLATE_PROMPT = function buildTemplatePrompt(opts) {
  const tpl = window.AA_WEBSITE_TEMPLATES.find((t) => t.id === opts.templateId) || window.AA_WEBSITE_TEMPLATES[0];
  const theme = window.AA_WEBSITE_THEMES.find((t) => t.id === opts.themeId) || window.AA_WEBSITE_THEMES[0];
  const siteName = (opts.siteName || "My Website").trim();
  const pages = Array.isArray(opts.pages) && opts.pages.length ? opts.pages : tpl.defaultPages;
  const extraIdea = (opts.extraIdea || "").trim();

  const lines = [
    `Build a complete, working, mobile-friendly "${tpl.name}" website named "${siteName}".`,
    `Colors & style: use ${theme.name} (${theme.primary} primary, ${theme.accent} accent, ${theme.bg} background, ${theme.text} dark readable text) with clean modern typography and comfortable spacing.`,
    `Pages & working navigation: include ${pages.join(", ")} with real working navigation links connecting every page (use clean HTML files like index.html, about.html, etc., sharing style.css and app.js).`,
    tpl.layoutInstructions,
    `SEO & polish: include descriptive <title>, <meta name="description">, OpenGraph tags, semantic HTML headings, and accessible buttons/labels on every page.`,
  ];
  if (extraIdea) {
    lines.push(`Extra ideas from me: ${extraIdea}`);
  }
  lines.push(`Update the files directly inside my active app folder and make sure all links, forms, and interactive buttons work cleanly with zero errors.`);
  return lines.join("\n\n");
};

window.AA_GUIDE_EXAMPLES = [
  {
    vague: "Make my website look nice.",
    better: "Use dark blue and warm yellow colors, make the main headline bigger, add rounded cards with gentle shadows, and make the navigation bar clean on phones.",
  },
  {
    vague: "Add a blog.",
    better: "Add a Blog page (blog.html) with 4 sample articles in a clean grid, category filter buttons, a search box, and a full article reader view when clicked.",
  },
  {
    vague: "I need a contact page.",
    better: "Add a Contact page (contact.html) with a Name, Email, and Message form. Show a friendly thank-you message after submitting and validate empty fields.",
  },
  {
    vague: "Something is broken.",
    better: "Check all my HTML, CSS, and JavaScript files for broken page links, missing images, or console errors, fix them, and summarize what you fixed in plain English.",
  },
];

window.AA_FILE_GLOSSARY = [
  {
    file: "index.html",
    icon: "🌐",
    role: "Your homepage blueprint",
    desc: "Holds the words, headings, menus, buttons, and layout order people see first. Think of it like the rooms and signs in a building.",
  },
  {
    file: "style.css",
    icon: "🎨",
    role: "Colors, fonts & spacing",
    desc: "Controls how your website looks — brand colors, button styles, card shadows, and how it adapts to phone vs desktop screens.",
  },
  {
    file: "app.js",
    icon: "⚙️",
    role: "Buttons, forms & smart behavior",
    desc: "Makes things actually respond when people click, search, filter, submit forms, save items, or play a game.",
  },
  {
    file: "about.html, blog.html…",
    icon: "📄",
    role: "Extra website pages",
    desc: "Each page of your website gets its own file so clicking menu links opens real pages just like a finished website.",
  },
  {
    file: "App Keys (.env)",
    icon: "🔑",
    role: "Private passwords for APIs",
    desc: "Stored safely outside your public code so you can connect weather, maps, email, or AI keys without exposing them.",
  },
];
