// Built-in themes. bg/text drive the colour engine; link and family (the row in the theme picker) are for the page.
// "word" reproduces Microsoft Word's dark mode (measured from reference screenshots).

export const THEMES = [
  { id: "word", family: "neutral", name: "Word Dark", bg: "#262626", text: "#F6F6F6", link: "#6CA9F5", note: "Matches Microsoft Word's dark mode" },
  { id: "amoled", family: "black", name: "AMOLED Black", bg: "#000000", text: "#E8E8E8", link: "#8AB4F8" },
  { id: "deep-black", family: "black", name: "Deep Black", bg: "#0B0B0B", text: "#E0E0E0", link: "#8AB4F8" },
  { id: "dark-gray", family: "neutral", name: "Dark Gray", bg: "#1E1E1E", text: "#D4D4D4", link: "#7CB7FF" },
  { id: "standard-gray", family: "neutral", name: "Standard Gray", bg: "#2D2D2D", text: "#E0E0E0", link: "#8AB4F8" },
  { id: "charcoal", family: "neutral", name: "Charcoal", bg: "#232629", text: "#D8DADC", link: "#7FB0E8" },
  { id: "soft-dark", family: "neutral", name: "Soft Dark", bg: "#33363B", text: "#D0D3D8", link: "#8EB8F0" },
  { id: "warm-dark", family: "warm", name: "Warm Dark", bg: "#1F1B18", text: "#E6DDD3", link: "#E8A66B" },
  { id: "sepia-dark", family: "warm", name: "Sepia Dark", bg: "#2A2118", text: "#D9C8A9", link: "#D9A25B" },
  { id: "cool-dark", family: "cool", name: "Cool Dark", bg: "#161B22", text: "#D6DEE8", link: "#79B8FF" },
  { id: "blue-dark", family: "cool", name: "Blue Dark", bg: "#0F1A2B", text: "#D8E4F5", link: "#7DB3FF" },
  { id: "midnight", family: "cool", name: "Midnight Blue", bg: "#0A1128", text: "#CFD8F0", link: "#7AA2FF" },
  { id: "green-dark", family: "cool", name: "Green Dark", bg: "#0F1C14", text: "#D3E8D8", link: "#7FD99A" },
  { id: "high-contrast", family: "black", name: "High Contrast", bg: "#000000", text: "#FFFFFF", link: "#FFD400" },
  { id: "night-red", family: "warm", name: "Night Red", bg: "#140A0A", text: "#E8B4A8", link: "#FF8A75", note: "Low blue light for night reading" },
  // light themes: softer than white paper, for reading by day
  { id: "sepia", family: "light", name: "Sepia", bg: "#F4ECD8", text: "#3B2F1E", link: "#8A4B0F", note: "Warm paper for reading by day" },
  { id: "soft-paper", family: "light", name: "Soft Paper", bg: "#E9E9E4", text: "#2A2A2A", link: "#1A4FA0", note: "Grey paper: less glare than white" },
  { id: "green-tint", family: "light", name: "Green Tint", bg: "#DCEADC", text: "#1E2C21", link: "#1D5C38", note: "Pale green, easy on the eyes" },
];

export const DEFAULT_THEME_ID = "word";
