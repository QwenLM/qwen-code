/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Swedish translations for Qwen Code CLI
// Svenska översättningar för Qwen Code CLI

export default {
  user: 'användare',
  assistant: 'assistent',
  thinking: 'resonemang',
  task: 'uppgift',
  compaction: 'komprimering',
  info: 'information',
  warning: 'varning',
  retry: 'nytt försök',
  'stop-hook': 'stopp-hook',
  'away-recap': 'frånvarosammanfattning',
  'user-shell': 'användarkommando',
  advisor: 'rådgivare',
  'arena-agent': 'Arena-agent',
  'arena-session': 'Arena-session',
  goal: 'mål',
  'Protected input': 'Skyddad inmatning',
  'Focused input. Cursor: {{position}}':
    'Fokuserad inmatning. Markör: {{position}}',
  'Unfocused input.': 'Ofokuserad inmatning.',
  'Focused Prompt: {{value}}': 'Fokuserad prompt: {{value}}',
  'Prompt: {{value}}': 'Prompt: {{value}}',
  'Focused Input: {{value}}': 'Fokuserad inmatning: {{value}}',
  'Input: {{value}}': 'Inmatning: {{value}}',
  'Placeholder: {{value}}': 'Platshållare: {{value}}',
  'Cursor: {{position}}': 'Markör: {{position}}',
  'Selected {{value}}': 'Vald: {{value}}',
  'Disabled {{value}}': 'Inaktiverad: {{value}}',
  'Focused Toggle on: {{value}}': 'Fokuserat reglage på: {{value}}',
  'Focused Toggle off: {{value}}': 'Fokuserat reglage av: {{value}}',
  'Toggle on: {{value}}': 'Reglage på: {{value}}',
  'Toggle off: {{value}}': 'Reglage av: {{value}}',
  'Conversation cleared.': 'Konversationen rensades.',
  '{{role}}: {{value}}': '{{role}}: {{value}}',
  'Revision {{value}}': 'Revision {{value}}',
  Dialog: 'Dialogruta',
  'Dialog closed. Focus: prompt.': 'Dialogrutan stängdes. Fokus: prompt.',
  'Dialog closed.': 'Dialogrutan stängdes.',
  'Waiting for confirmation': 'Väntar på bekräftelse',
  'Working. Escape to cancel.': 'Arbetar. Tryck på Escape för att avbryta.',
  'History items {{start}}-{{end}} of {{total}}':
    'Historikposter {{start}}–{{end}} av {{total}}',
  'Worktree: {{value}}': 'Worktree: {{value}}',
  'Workflow mode: on': 'Arbetsflödesläge: på',
  'Workflow mode: on (unavailable)': 'Arbetsflödesläge: på (otillgängligt)',
  'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.':
    'Skift+Upp/Ner eller PageUp/PageDown för att läsa historik; Ctrl+Home/End för första/senaste.',
  "You've used up your weekly credits.{{reset}} You can wait or run /upgrade to get more credits.":
    'Du har förbrukat dina veckokrediter.{{reset}} Du kan vänta eller köra /upgrade för att få fler krediter.',
  "You've used up your weekly credits.{{reset}} Please try again after the reset.":
    'Du har förbrukat dina veckokrediter.{{reset}} Försök igen efter återställningen.',
  "You've used up your credits.{{reset}} Please try again after the reset.":
    'Du har förbrukat dina krediter.{{reset}} Försök igen efter återställningen.',
  ' Your credits are expected to reset in {{time}}.':
    ' Dina krediter förväntas återställas om {{time}}.',
  '{{days}} and {{hours}}': '{{days}} och {{hours}}',
  '1 day': '1 dag',
  '{{count}} days': '{{count}} dagar',
  '1 hour': '1 timme',
  '{{count}} hours': '{{count}} timmar',
  Retry: 'Försök igen',
  'Connecting…': 'Ansluter…',
  'Loading models from provider…': 'Läser in modeller från leverantören…',
  'Could not list models. Enter model IDs manually.':
    'Kunde inte lista modeller. Ange modell-ID manuellt.',
  'Recommended models · provider list unavailable, showing built-ins':
    'Rekommenderade modeller · leverantörslistan är otillgänglig, visar inbyggda',
  'Generated UI': 'Generated UI',
  'Enable bundled Generated UI in supported local sessions. Restart the owning session to apply changes.':
    'Aktivera inbyggd Generated UI i lokala sessioner som stöder det. Starta om den aktuella sessionen för att tillämpa ändringarna.',

  'Cannot disable an extension-provided MCP server here.':
    'Det går inte att inaktivera en MCP-server från ett tillägg här.',
  'Cleared authentication for "{{name}}".':
    'Rensade autentiseringen för "{{name}}".',
  'MCP "{{name}}" disabled for all projects.':
    'MCP "{{name}}" inaktiverades för alla projekt.',
  'Enable extension "{{name}}" to manage this MCP server.':
    'Aktivera tillägget "{{name}}" för att hantera den här MCP-servern.',
  'Extension-provided MCP servers cannot be favorited.':
    'MCP-servrar från tillägg kan inte läggas till i favoriter.',

  'User level': 'Användarnivå',
  'Project level': 'Projektnivå',
  'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.':
    'Inklistring av bilder från urklipp är inte tillgänglig eftersom den inbyggda urklippsmodulen inte kunde läsas in. Installera om Qwen Code eller använd installation via npm.',
  'Clipboard image paste is unavailable: no supported clipboard tool was reached. On Linux, install `wl-clipboard` (Wayland) or `xclip` (X11), or set DISPLAY/WAYLAND_DISPLAY if running headless.':
    'Inklistring av bilder från urklipp är inte tillgänglig: inget urklippsverktyg som stöds kunde nås. På Linux installerar du `wl-clipboard` (Wayland) eller `xclip` (X11), eller anger DISPLAY/WAYLAND_DISPLAY om du kör utan grafiskt gränssnitt.',

  // ==========================================================================
  // Extensions manager dialog (Installed / Discover / Sources tabs)
  // ==========================================================================
  ' · {{marketplace}} (Tab to clear)': ' · {{marketplace}} (Tab för att rensa)',
  '"{{name}}" {{state}}.': '"{{name}}": {{state}}.',
  '(Tab / ←→ to switch)': '(Tab / ←→ för att växla)',
  '+ Add new marketplace': '+ Lägg till ny marknadsplats',
  '+ Install a new extension': '+ Installera nytt tillägg',
  Actions: 'Åtgärder',
  'Add Marketplace': 'Lägg till marknadsplats',
  'Add a marketplace in the Sources tab to discover extensions.':
    'Lägg till en marknadsplats under fliken Källor för att upptäcka tillägg.',
  'Add new': 'Lägg till ny',
  'Add to Favorites': 'Lägg till i favoriter',
  'Added "{{name}}" to favorites.': 'Lade till "{{name}}" i favoriter.',
  'Added marketplace "{{name}}".': 'Lade till marknadsplatsen "{{name}}".',
  'Adding...': 'Lägger till...',
  'Back to extension list': 'Tillbaka till listan över tillägg',
  'Browse extensions ({{count}})': 'Bläddra bland tillägg ({{count}})',
  'By: {{a}}': 'Av: {{a}}',
  'Change scope': 'Ändra omfång',
  'Change scope for "{{name}}":': 'Ändra omfång för "{{name}}":',
  'Changing scope...': 'Ändrar omfång...',
  'Uninstalling "{{name}}"...': 'Avinstallerar "{{name}}"...',
  'Update available for "{{name}}".': 'Uppdatering tillgänglig för "{{name}}".',
  '"{{name}}" is already up to date.': '"{{name}}" är redan uppdaterat.',
  'Checking "{{name}}" for updates...':
    'Söker efter uppdateringar för "{{name}}"...',
  '"{{name}}" does not support update checks.':
    '"{{name}}" stöder inte uppdateringskontroller.',
  '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).':
    'Det går inte att söka efter uppdateringar för "{{name}}" (tillägg från marknadsplatsen för Claude uppdateras genom ominstallation).',
  'Failed to check "{{name}}" for updates.':
    'Kunde inte söka efter uppdateringar för "{{name}}".',
  'Claude plugin marketplace': 'Marknadsplats för Claude-tillägg',
  Commands: 'Kommandon',
  'Components:': 'Komponenter:',
  'Could not load this marketplace.':
    'Kunde inte läsa in den här marknadsplatsen.',
  'Current: {{scope}}': 'Aktuellt: {{scope}}',
  Disabled: 'Inaktiverad',
  Discover: 'Upptäck',
  'Disabling "{{name}}"...': 'Inaktiverar "{{name}}"...',
  'Disabling MCP "{{name}}"...': 'Inaktiverar MCP "{{name}}"...',
  'Discover extensions': 'Upptäck tillägg',
  'Discovering extensions...': 'Söker efter tillägg...',
  'Enabling "{{name}}"...': 'Aktiverar "{{name}}"...',
  'Enabling MCP "{{name}}"...': 'Aktiverar MCP "{{name}}"...',
  'Enter extension source:': 'Ange källa för tillägg:',
  'Enter marketplace source (Claude format):':
    'Ange marknadsplatskälla (Claude-format):',
  'Examples:': 'Exempel:',
  'Extension details': 'Detaljer för tillägg',
  'Extension v{{version}}': 'Tillägg v{{version}}',
  'Extensions are not available in this environment.':
    'Tillägg är inte tillgängliga i den här miljön.',
  'Failed to open {{url}}': 'Kunde inte öppna {{url}}',
  Favorites: 'Favoriter',
  'Global (User Scope)': 'Globalt (användaromfång)',
  'Install Extension': 'Installera tillägg',
  'Install for the current workspace (project scope)':
    'Installera för aktuell arbetsyta (projektomfång)',
  'Install for you (user scope)': 'Installera för dig (användaromfång)',
  'Install {{count}} extension(s) to which scope?':
    'I vilket omfång vill du installera {{count}} tillägg?',
  Installed: 'Installerade',
  'Installed extension "{{name}}".': 'Installerade tillägget "{{name}}".',
  'Installed extensions ({{count}}):': 'Installerade tillägg ({{count}}):',
  'Installed {{count}} extension(s).': 'Installerade {{count}} tillägg.',
  '{{name}}: installed, but the scope rollback failed — it may be disabled at all scopes; re-enable it from the Installed tab.':
    '{{name}}: installerat, men återställningen av omfånget misslyckades — det kan vara inaktiverat i alla omfång; aktivera det igen under fliken Installerade.',
  'Could not change scope, and the rollback also failed — "{{name}}" may be disabled at all scopes. Re-enable it from the Installed tab. ({{error}})':
    'Kunde inte ändra omfång, och återställningen misslyckades också — "{{name}}" kan vara inaktiverat i alla omfång. Aktivera det igen under fliken Installerade. ({{error}})',
  'Installed {{ok}}, failed {{fail}}: {{detail}}':
    'Installerade: {{ok}}, misslyckades: {{fail}}: {{detail}}',
  'Installing...': 'Installerar...',
  'Last updated: {{date}}': 'Senast uppdaterad: {{date}}',
  MCP: 'MCP',
  'MCP "{{name}}" {{state}}.': 'MCP "{{name}}": {{state}}.',
  'MCP servers': 'MCP-servrar',
  'Mark for Update': 'Markera för uppdatering',
  Marketplaces: 'Marknadsplatser',
  'No extensions discovered.': 'Inga tillägg hittades.',
  'No extensions match your search.': 'Inga tillägg matchar din sökning.',
  'No extensions or marketplaces added yet.':
    'Inga tillägg eller marknadsplatser har lagts till ännu.',
  'No homepage available.': 'Ingen hemsida tillgänglig.',
  'No installable extensions selected.': 'Inga installerbara tillägg valda.',
  'No plugins or MCP servers installed.':
    'Inga tillägg eller MCP-servrar installerade.',
  None: 'Ingen',
  'Note: Uninstall permanently removes this extension.':
    'Obs: Avinstallation tar bort det här tillägget permanent.',
  'Open homepage': 'Öppna hemsida',
  'Project (Workspace)': 'Projekt (arbetsyta)',
  'Refreshed {{count}} extension(s).': 'Uppdaterade {{count}} tillägg.',
  'Remove from Favorites': 'Ta bort från favoriter',
  'Remove marketplace': 'Ta bort marknadsplats',
  'Remove marketplace "{{name}}"?':
    'Vill du ta bort marknadsplatsen "{{name}}"?',
  'Removed "{{name}}" from favorites.': 'Tog bort "{{name}}" från favoriter.',
  'Removed marketplace "{{name}}".': 'Tog bort marknadsplatsen "{{name}}".',
  'Scope:': 'Omfång:',
  'Set "{{name}}" scope to {{scope}}.':
    'Ändrade omfång för "{{name}}" till {{scope}}.',
  Sources: 'Källor',
  'Type to search · Space to toggle · Enter to view · Ctrl+R refresh · Esc to go back':
    'Skriv för att söka · Mellanslag växla · Enter visa · Ctrl+R uppdatera · Esc tillbaka',
  Uninstall: 'Avinstallera',
  'Uninstalled "{{name}}".': 'Avinstallerade "{{name}}".',
  'Update Now': 'Uppdatera nu',
  'Update marketplace': 'Uppdatera marknadsplats',
  'Update marketplace (last updated {{date}})':
    'Uppdatera marknadsplats (senast uppdaterad {{date}})',
  'Could not update marketplace "{{name}}".':
    'Kunde inte uppdatera marknadsplatsen "{{name}}".',
  'Updated "{{name}}".': 'Uppdaterade "{{name}}".',
  'Updated marketplace "{{name}}".': 'Uppdaterade marknadsplatsen "{{name}}".',
  'Use the Discover tab to find and install plugins.':
    'Använd fliken Upptäck för att hitta och installera tillägg.',
  'Version: {{v}}': 'Version: {{v}}',
  'Will install:': 'Kommer att installera:',
  'Would open: {{url}}': 'Skulle öppna: {{url}}',
  'Y/Enter to confirm · N/Esc to cancel': 'Y/Enter bekräfta · N/Esc avbryt',
  'Press R to retry · Esc to go back':
    'Tryck på R för nytt försök · Esc tillbaka',
  'Enter to select · R refresh · Esc to go back':
    'Enter välj · R uppdatera · Esc tillbaka',
  'from {{marketplace}}': 'från {{marketplace}}',
  installed: 'installerat',
  '{{count}} Agents': 'Agenter: {{count}}',
  '{{count}} Workflows': 'Arbetsflöden: {{count}}',
  '{{count}} Commands': 'Kommandon: {{count}}',
  '{{count}} MCP': 'MCP: {{count}}',
  '{{count}} Skills': 'Färdigheter: {{count}}',
  '{{count}} available extensions': 'Tillgängliga tillägg: {{count}}',
  '↑ more above': '↑ fler ovanför',
  '↑↓ navigate · Enter open · d remove marketplace · Esc close':
    '↑↓ navigera · Enter öppna · d ta bort marknadsplats · Esc stäng',
  '↑↓ navigate · Enter select · Esc close':
    '↑↓ navigera · Enter välj · Esc stäng',
  '↑↓ navigate · Enter select · d remove marketplace · Esc close':
    '↑↓ navigera · Enter välj · d ta bort marknadsplats · Esc stäng',
  '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close':
    '↑↓ navigera · Mellanslag aktivera/inaktivera · f favorit · Enter detaljer · Esc stäng',
  '↓ more below': '↓ fler nedanför',
  '⚠ Make sure you trust an extension before installing, updating, or using it. We cannot verify what MCP servers, files, or other software an extension includes, or that it works as intended. See the extension homepage for more information.':
    '⚠ Kontrollera att du litar på ett tillägg innan du installerar, uppdaterar eller använder det. Vi kan inte verifiera vilka MCP-servrar, filer eller annan programvara ett tillägg innehåller, eller att det fungerar som avsett. Se tilläggets hemsida för mer information.',

  // ============================================================================
  // Tool display names (chat-stream badge labels)
  // ----------------------------------------------------------------------------
  // Namespaced `toolDisplayName.<English display name>` keys (from core
  // English entry maps to itself; `localizeToolDisplayName` detects that
  // ============================================================================
  'toolDisplayName.Exec': 'Kör kod',
  'toolDisplayName.Edit': 'Redigera',
  'toolDisplayName.WriteFile': 'Skriv fil',
  'toolDisplayName.ReadFile': 'Läs fil',
  'toolDisplayName.ZoomImage': 'Zooma bild',
  'toolDisplayName.Grep': 'Grep',
  'toolDisplayName.Glob': 'Glob',
  'toolDisplayName.Shell': 'Kör kommando',
  'toolDisplayName.Shell Command': 'Shell-kommando',
  'toolDisplayName.TodoList': 'Att göra-lista',
  'toolDisplayName.Goal': 'Mål',
  'toolDisplayName.UpdateGoal': 'Uppdatera mål',
  'toolDisplayName.ProposeGoal': 'Föreslå mål',
  'toolDisplayName.SaveMemory': 'Spara minne',
  'toolDisplayName.ManageMemory': 'Hantera minne',
  'toolDisplayName.SearchMemory': 'Sök i minnet',
  'toolDisplayName.Agent': 'Agent',
  'toolDisplayName.Advisor': 'Rådgivare',
  'toolDisplayName.Artifact': 'Artefakt',
  'toolDisplayName.RecordArtifact': 'Registrera artefakt',
  'toolDisplayName.RecordSource': 'Registrera källa',
  'toolDisplayName.ReportFindings': 'Rapportera resultat',
  'toolDisplayName.DisplayImage': 'Visa bild',
  'toolDisplayName.PruneToolResult': 'Korta ner verktygsresultat',
  'toolDisplayName.Skill': 'Färdighet',
  'toolDisplayName.EnterPlanMode': 'Starta planeringsläge',
  'toolDisplayName.ExitPlanMode': 'Avsluta planeringsläge',
  'toolDisplayName.WebFetch': 'Hämta webbsida',
  'toolDisplayName.WebSearch': 'Webbsökning',
  'toolDisplayName.ListFiles': 'Lista filer',
  'toolDisplayName.Lsp': 'LSP',
  'toolDisplayName.AskUserQuestion': 'Fråga användaren',
  'toolDisplayName.AskUserQuestionAsync': 'Asynkron fråga till användaren',
  'toolDisplayName.WaitForUserInput': 'Vänta på användarsvar',
  'toolDisplayName.CronCreate': 'Skapa schema',
  'toolDisplayName.CronList': 'Lista scheman',
  'toolDisplayName.CronDelete': 'Ta bort schema',
  'toolDisplayName.AutofixPr': 'Autofix för PR',
  'toolDisplayName.LoopWakeup': 'Väck loop',
  'toolDisplayName.CreateSubSession': 'Skapa undersession',
  'toolDisplayName.ListSubSessions': 'Lista undersessioner',
  'toolDisplayName.WaitSubSessions': 'Vänta på undersessioner',
  'toolDisplayName.ListAgents': 'Lista agenter',
  'toolDisplayName.TaskCreate': 'Skapa uppgift',
  'toolDisplayName.TaskUpdate': 'Uppdatera uppgift',
  'toolDisplayName.TaskList': 'Uppgiftslista',
  'toolDisplayName.TaskStop': 'Stoppa uppgift',
  'toolDisplayName.TeamCreate': 'Skapa team',
  'toolDisplayName.TeamDelete': 'Ta bort team',
  'toolDisplayName.TeamPlanApproval': 'Godkänn teamplan',
  'toolDisplayName.SendMessage': 'Skicka meddelande',
  'toolDisplayName.RequestShutdown': 'Begär avslut',
  'toolDisplayName.StructuredOutput': 'Strukturerad utdata',
  'toolDisplayName.Monitor': 'Övervaka',
  'toolDisplayName.NotebookEdit': 'Redigera anteckningsbok',
  'toolDisplayName.ToolSearch': 'Sök verktyg',
  'toolDisplayName.ToolCall': 'Verktygsanrop',
  'toolDisplayName.EnterWorktree': 'Gå in i worktree',
  'toolDisplayName.ExitWorktree': 'Lämna worktree',
  'toolDisplayName.Workflow': 'Arbetsflöde',
  'toolDisplayName.ReadMcpResource': 'Läs MCP-resurs',
  'toolDisplayName.McpEvents': 'MCP-händelser',
  'toolDisplayName.SubscribeMcpEvent': 'Prenumerera på MCP-händelse',
  'toolDisplayName.ImageGen': 'Generera bild',
  'toolDisplayName.DownsampleImage': 'Skala ner bild',
  'toolDisplayName.DownscaleVideo': 'Skala ner video',
  'toolDisplayName.DownsampleAudio': 'Sampla ner ljud',
  'toolDisplayName.ExtractKeyframes': 'Extrahera nyckelbilder',
  'toolDisplayName.ExtractAudio': 'Extrahera ljud',
  'toolDisplayName.ClipVideo': 'Klipp video',
  'toolDisplayName.ClipImage': 'Beskär bild',
  'toolDisplayName.ClipAudio': 'Klipp ljud',
  'toolDisplayName.CaptionImage': 'Beskriv bild',
  'toolDisplayName.CaptionAudio': 'Beskriv ljud',
  'toolDisplayName.OcrImage': 'Textigenkänning (OCR)',
  'toolDisplayName.UnderstandVideoSegments': 'Analysera videosegment',
  'toolDisplayName.ConvertImage': 'Konvertera bild',
  'toolDisplayName.TranscribeAudio': 'Transkribera ljud',
  'toolDisplayName.RecallMediaMemory': 'Hämta mediaminne',
  '[fixed-only: runs via media policies, not the model]':
    '[fast policy: körs via mediapolicyer, inte av modellen]',
  // ============================================================================
  // Help / UI Components
  // ============================================================================
  // Attachment hints
  '↑ to manage attachments': '↑ hantera bilagor',
  '← → select, Delete to remove, ↓ to exit':
    '← → välj, Delete ta bort, ↓ avsluta',
  'Attachments: ': 'Bilagor: ',
  'Basics:': 'Grunder:',
  'Add context': 'Lägg till kontext',
  'Use {{symbol}} to specify files for context (e.g., {{example}}) to target specific files or folders.':
    'Använd {{symbol}} för att ange filer som kontext (t.ex. {{example}}) för att rikta in dig på specifika filer eller mappar.',
  '@': '@',
  '@src/myFile.ts': '@src/myFile.ts',
  'Shell mode': 'Shell-läge',
  'YOLO mode': 'YOLO-läge',
  'Auto mode': 'Autoläge',
  'auto_mode.entry_notice':
    'Autoläge aktiverat.\n   En LLM-klassificerare utvärderar varje verktygsanrop — säkra åtgärder godkänns automatiskt,\n   riskfyllda blockeras. Avsluta: Skift+Tab eller /approval-mode default.',
  'plan mode': 'planeringsläge',
  'auto-accept edits': 'godkänn redigeringar automatiskt',
  'Accepting edits': 'Godkänner redigeringar',
  '(shift + tab to cycle)': '(Skift + Tab för att växla)',
  '(tab to cycle)': '(Tab för att växla)',
  'Execute shell commands via {{symbol}} (e.g., {{example1}}) or use natural language (e.g., {{example2}}).':
    'Kör shell-kommandon via {{symbol}} (t.ex. {{example1}}) eller använd naturligt språk (t.ex. {{example2}}).',
  '!': '!',
  '!npm run start': '!npm run start',
  'start server': 'starta servern',
  'Commands:': 'Kommandon:',
  'shell command': 'shell-kommando',
  'Model Context Protocol command (from external servers)':
    'Model Context Protocol-kommando (från externa servrar)',
  'Keyboard Shortcuts:': 'Kortkommandon:',
  'Toggle this help display': 'Visa eller dölj den här hjälpen',
  'Toggle shell mode': 'Växla shell-läge',
  'Open command menu': 'Öppna kommandomeny',
  'Add file context': 'Lägg till filkontext',
  'Accept suggestion / Autocomplete': 'Acceptera förslag / autokomplettera',
  'Reverse search history': 'Sök bakåt i historiken',
  'Press ? again to close': 'Tryck på ? igen för att stänga',
  // Keyboard shortcuts panel descriptions
  'for shell mode': 'för shell-läge',
  'for commands': 'för kommandon',
  'for file paths': 'för filsökvägar',
  'to clear input': 'för att rensa inmatning',
  'to cycle approvals': 'för att växla godkännandeläge',
  'to quit': 'för att avsluta',
  'for newline': 'för radbrytning',
  'to clear screen': 'för att rensa skärmen',
  'to search history': 'för att söka i historiken',
  'to paste images': 'för att klistra in bilder',
  'for external editor': 'för extern redigerare',
  'to expand details': 'för att visa detaljer',
  'Jump through words in the input': 'Hoppa mellan ord i inmatningen',
  'Close dialogs, cancel requests, or quit application':
    'Stäng dialogrutor, avbryt förfrågningar eller avsluta programmet',
  'New line': 'Ny rad',
  'New line (Alt+Enter works for certain linux distros)':
    'Ny rad (Alt+Enter fungerar i vissa Linux-distributioner)',
  'Clear the screen': 'Rensa skärmen',
  'Open input in external editor': 'Öppna inmatning i extern redigerare',
  'Send message': 'Skicka meddelande',
  'Initializing...': 'Initierar...',
  'Connecting to MCP servers... ({{connected}}/{{total}})':
    'Ansluter till MCP-servrar... ({{connected}}/{{total}})',
  'Type your message or @path/to/file':
    'Skriv ditt meddelande eller @sökväg/till/fil',
  '? for shortcuts': '? för kortkommandon',
  'Pasting…': 'Klistrar in…',
  "Press 'i' for INSERT mode and 'Esc' for NORMAL mode.":
    "Tryck på 'i' för INSERT-läge och 'Esc' för NORMAL-läge.",
  'Cancel operation / Clear input (double press)':
    'Avbryt åtgärd / rensa inmatning (dubbeltryck)',
  'Cycle approval modes': 'Växla godkännandelägen',
  'Cycle through your prompt history': 'Bläddra igenom din prompthistorik',
  'For a full list of shortcuts, see {{docPath}}':
    'En fullständig lista över kortkommandon finns i {{docPath}}',
  'docs/keyboard-shortcuts.md': 'docs/keyboard-shortcuts.md',
  'for help on Qwen Code': 'för hjälp om Qwen Code',
  'show version info': 'visa versionsinformation',
  'show paths for current session files and logs':
    'visa sökvägar för aktuell sessions filer och loggar',
  'submit a bug report': 'skicka en felrapport',
  Status: 'Status',

  // ============================================================================
  // System Information Fields
  // ============================================================================
  'Qwen Code': 'Qwen Code',
  Runtime: 'Körtidsmiljö',
  OS: 'Operativsystem',
  Auth: 'Autentisering',
  Model: 'Modell',
  'Fast Model': 'Snabbmodell',
  Sandbox: 'Sandlåda',
  'Session ID': 'Sessions-ID',
  'Base URL': 'Bas-URL',
  Proxy: 'Proxy',
  'Memory Usage': 'Minnesanvändning',
  'IDE Client': 'IDE-klient',

  // ============================================================================
  // Commands - General
  // ============================================================================
  'Analyzes the project and creates a tailored QWEN.md file.':
    'Analyserar projektet och skapar en anpassad QWEN.md-fil.',
  'List available Qwen Code tools. Usage: /tools [desc]':
    'Lista tillgängliga verktyg i Qwen Code. Användning: /tools [desc]',
  'Open the skills panel (browse, search, toggle, pick).':
    'Öppna färdighetspanelen (bläddra, sök, växla, välj).',
  'Move this session to a new working directory':
    'Flytta den här sessionen till en ny arbetskatalog',
  'Wait for background agents to finish or stop them in /tasks before changing directories.':
    'Vänta tills bakgrundsagenter har slutförts eller stoppa dem i /tasks innan du byter katalog.',
  // SkillsManagerDialog (the panel `/skills` opens)
  'Manage Skills': 'Hantera färdigheter',
  'Skills configuration saved.': 'Färdighetskonfigurationen sparades.',
  'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.':
    'Färdighetskonfigurationen sparades, men uppdateringen misslyckades: {{error}}. Starta om för att säkerställa att det nya läget tillämpas.',
  'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.':
    'Arbetsytan är obetrodd; arbetsyteinställningar ignoreras i den sammanslagna konfigurationen. Kör /trust först för att spara färdighetsändringar här, eller redigera ~/.qwen/settings.json direkt för att hantera färdigheter i användaromfånget.',
  'SkillManager not available.': 'SkillManager är inte tillgänglig.',
  'Loading skills…': 'Läser in färdigheter…',
  'Failed to load skills: {{error}}':
    'Kunde inte läsa in färdigheter: {{error}}',
  'Failed to save skills configuration: {{error}}':
    'Kunde inte spara färdighetskonfigurationen: {{error}}',
  'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.':
    'Alla tillgängliga färdigheter är inaktiverade. Redigera ~/.qwen/settings.json eller .qwen/settings.json (skills.disabled) för att aktivera dem igen.',
  'Press esc to close.': 'Tryck på Esc för att stänga.',
  '{{count}} skills · ': 'Färdigheter: {{count}} · ',
  '{{matched}} / {{total}} skills · ':
    'Färdigheter: {{matched}} / {{total}} · ',
  'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope':
    'Mellanslag växla · Enter välj (fyll inmatning) · Esc spara och avsluta · arbetsyteomfång',
  'Search:': 'Sök:',
  'type to filter…': 'skriv för att filtrera…',
  'No skills are currently available.':
    'Inga färdigheter är tillgängliga just nu.',
  'No skills match the search.': 'Inga färdigheter matchar sökningen.',
  'Locked by settings entries you cannot toggle here:':
    'Låsta av inställningsposter som du inte kan växla här:',
  '{{count}} locked not shown': 'Låsta (visas ej): {{count}}',
  'higher scope': 'högre omfång',
  '  {{name}} {{description}}  [locked: {{scope}}]':
    '  {{name}} {{description}}  [låst: {{scope}}]',
  '↑/↓ navigate · backspace edits search':
    '↑/↓ navigera · Backsteg redigerar sökning',
  Bundled: 'Inbyggd',
  'Available Qwen Code CLI tools:': 'Tillgängliga verktyg i Qwen Code CLI:',
  'No tools available': 'Inga verktyg tillgängliga',
  'View or change the approval mode for tool usage':
    'Visa eller ändra godkännandeläge för verktygsanvändning',
  'Invalid approval mode "{{arg}}". Valid modes: {{modes}}':
    'Ogiltigt godkännandeläge "{{arg}}". Giltiga lägen: {{modes}}',
  'Approval mode set to "{{mode}}"':
    'Godkännandeläget har angetts till "{{mode}}"',
  'View or change the language setting': 'Visa eller ändra språkinställningen',
  'List background tasks (text dump — interactive dialog opens via the footer pill)':
    'Lista bakgrundsuppgifter (textutskrift — interaktiv dialog öppnas via sidfotsknappen)',
  'Delete a previous session': 'Ta bort en tidigare session',
  'Run installation and environment diagnostics':
    'Kör installations- och miljödiagnostik',
  'Browse dynamic model catalogs and choose which models stay enabled locally':
    'Bläddra i dynamiska modellkataloger och välj vilka modeller som ska vara aktiverade lokalt',
  'Generate a one-line session recap now':
    'Skapa en sammanfattning av sessionen på en rad nu',
  'Rename the current conversation. --auto lets the fast model pick a title.':
    'Byt namn på den aktuella konversationen. Med --auto väljer snabbmodellen en titel.',
  'Rewind conversation to a previous turn':
    'Spola tillbaka konversationen till en tidigare omgång',
  'Rewind Conversation': 'Spola tillbaka konversation',
  'No user turns to rewind to.':
    'Det finns inga användaromgångar att spola tillbaka till.',
  'Rewind to: ': 'Spola tillbaka till: ',
  'Restore code and conversation': 'Återställ kod och konversation',
  'Restore conversation only': 'Återställ endast konversation',
  'Restore code only': 'Återställ endast kod',
  'Never mind': 'Avbryt',
  'Computing file changes...': 'Beräknar filändringar...',
  'Restoring...': 'Återställer...',
  'Restored {{count}} file(s).': 'Återställde {{count}} fil(er).',
  'Failed to restore files: {{error}}':
    'Kunde inte återställa filer: {{error}}',
  'Rewind failed: {{error}}': 'Tillbakaspolning misslyckades: {{error}}',
  'Cannot rewind conversation: no active model client.':
    'Kan inte spola tillbaka konversationen: ingen aktiv modellklient.',
  'Code restored, but conversation could not be rewound (no active client).':
    'Koden återställdes, men konversationen kunde inte spolas tillbaka (ingen aktiv klient).',
  'Conversation rewound. Edit your prompt and press Enter to continue.':
    'Konversationen spolades tillbaka. Redigera din prompt och tryck på Enter för att fortsätta.',
  'Rewinding does not affect files edited manually or via shell commands.':
    'Tillbakaspolning påverkar inte filer som redigerats manuellt eller via shell-kommandon.',
  'Cannot rewind to a turn that was compressed. Try a more recent turn.':
    'Kan inte spola tillbaka till en komprimerad omgång. Försök med en nyare omgång.',
  'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.':
    'Kan inte spola tillbaka konversationen till den här omgången: den matchar inte längre modellhistoriken (till exempel efter ett nytt försök). Försök med en nyare omgång.',
  'Cannot safely restore {{files}}. The files changed or their history is incomplete.':
    'Kan inte återställa {{files}} på ett säkert sätt. Filerna har ändrats eller deras historik är ofullständig.',
  'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).':
    'Filåterställning är inte tillgänglig för den här omgången (inga sparade filändringar, eller så skedde omgången före den aktuella sessionen).',
  '(+{{insertions}} -{{deletions}} in {{count}} file)':
    '(+{{insertions}} -{{deletions}} i {{count}} fil)',
  '(+{{insertions}} -{{deletions}} in {{count}} files)':
    '(+{{insertions}} -{{deletions}} i {{count}} filer)',
  'Failed to restore {{count}} file(s): {{files}}':
    'Kunde inte återställa {{count}} fil(er): {{files}}',
  'Cannot restore files: this turn was created before file checkpointing was enabled.':
    'Kan inte återställa filer: den här omgången skapades innan filkontrollpunkter aktiverades.',
  'No files needed to be restored.': 'Inga filer behövde återställas.',
  '↑↓ to navigate · Enter to select · Esc to go back':
    '↑↓ navigera · Enter välj · Esc tillbaka',
  '↑↓ to navigate · Enter to select · Esc to cancel':
    '↑↓ navigera · Enter välj · Esc avbryt',
  'Enter/Y to confirm · Esc/N to go back': 'Enter/Y bekräfta · Esc/N tillbaka',
  'change the theme': 'byt tema',
  'Select Theme': 'Välj tema',
  Preview: 'Förhandsgranskning',
  '(Use Enter to select, Tab to configure scope)':
    '(Enter för att välja, Tab för att ställa in omfång)',
  '(Use Enter to apply scope, Tab to go back)':
    '(Enter för att tillämpa omfång, Tab för att gå tillbaka)',
  'Theme configuration unavailable due to NO_COLOR env variable.':
    'Temakonfiguration är inte tillgänglig på grund av miljövariabeln NO_COLOR.',
  'Theme "{{themeName}}" not found.': 'Temat "{{themeName}}" hittades inte.',
  'Theme "{{themeName}}" not found in selected scope.':
    'Temat "{{themeName}}" hittades inte i det valda omfånget.',
  'Clear conversation history and free up context':
    'Rensa konversationshistoriken och frigör kontext',
  'Compresses the context by replacing it with a summary.':
    'Komprimerar kontexten genom att ersätta den med en sammanfattning.',
  'Fast context compression without AI. Strips old tool outputs and thinking parts.':
    'Snabb kontextkomprimering utan AI. Tar bort gamla verktygsutdata och resonemangsdelar.',
  'open full Qwen Code documentation in your browser':
    'öppna den fullständiga dokumentationen för Qwen Code i webbläsaren',
  'Configuration not available.': 'Konfigurationen är inte tillgänglig.',
  'Connect an LLM provider': 'Anslut en LLM-leverantör',
  'Copy to clipboard: reply, code (by lang), LaTeX, or Mermaid. N = Nth-latest message, index = block number':
    'Kopiera till urklipp: svar, kod (per språk), LaTeX eller Mermaid. N = N:te senaste meddelandet, index = blocknummer',
  'Show working-tree change stats versus HEAD':
    'Visa ändringsstatistik för arbetskatalogen jämfört med HEAD',
  'Could not determine current working directory.':
    'Kunde inte fastställa aktuell arbetskatalog.',
  'Failed to compute git diff stats':
    'Kunde inte beräkna statistik för git diff',
  'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.':
    'Ingen diff tillgänglig. Antingen är detta inget Git-arkiv, HEAD saknas eller så pågår en merge/rebase/cherry-pick/revert.',
  'Clean working tree — no changes against HEAD.':
    'Ren arbetskatalog — inga ändringar mot HEAD.',
  '{{count}} file changed, +{{added}} / -{{removed}}':
    '{{count}} fil ändrad, +{{added}} / -{{removed}}',
  '{{count}} files changed, +{{added}} / -{{removed}}':
    '{{count}} filer ändrade, +{{added}} / -{{removed}}',
  '{{count}} file changed': '{{count}} fil ändrad',
  '{{count}} files changed': '{{count}} filer ändrade',
  '…and {{hidden}} more (showing first {{shown}})':
    '…och {{hidden}} till (visar de första {{shown}})',
  '(binary)': '(binär)',
  '(binary, new)': '(binär, ny)',
  '(new)': '(ny)',
  '(new, partial)': '(ny, delvis)',
  '(deleted)': '(borttagen)',
  '(binary, deleted)': '(binär, borttagen)',

  // ============================================================================
  // Commands - Agents
  // ============================================================================
  'Manage subagents for specialized task delegation.':
    'Hantera underagenter för specialiserad uppgiftsdelegering.',
  'Manage existing subagents (view, edit, delete).':
    'Hantera befintliga underagenter (visa, redigera, ta bort).',
  'Create a new subagent with guided setup.':
    'Skapa en ny underagent med guidad konfiguration.',
  'Create a reusable skill from a knowledge source (file, URL, conversation, or text).':
    'Skapa en återanvändbar färdighet från en kunskapskälla (fil, URL, konversation eller text).',
  'The current model or provider does not support native video input for /learn. Switch to a video-capable model on an OpenAI-compatible provider and try again.':
    'Den aktuella modellen eller leverantören stöder inte inbyggd videoinmatning för /learn. Byt till en modell med videostöd hos en OpenAI-kompatibel leverantör och försök igen.',
  'YouTube page URLs cannot be sent as native video input. Download the video into your workspace and pass the local video file path to /learn.':
    'Webbadresser till YouTube-sidor kan inte skickas som inbyggd videoinmatning. Ladda ner videon till din arbetsyta och ange sökvägen till den lokala videofilen för /learn.',
  'The local video could not be attached for /learn.':
    'Den lokala videon kunde inte bifogas för /learn.',

  // ============================================================================
  // Agents - Management Dialog
  // ============================================================================
  Agents: 'Agenter',
  'Choose Action': 'Välj åtgärd',
  'Edit {{name}}': 'Redigera {{name}}',
  'Edit Tools: {{name}}': 'Redigera verktyg: {{name}}',
  'Edit Color: {{name}}': 'Redigera färg: {{name}}',
  'Delete {{name}}': 'Ta bort {{name}}',
  'Unknown Step': 'Okänt steg',
  'Esc to close': 'Esc stäng',
  Transcript: 'Transkription',
  'Read {{count}} file': 'Läste {{count}} fil',
  'Read {{count}} files': 'Läste {{count}} filer',
  'Reading {{count}} file': 'Läser {{count}} fil',
  'Reading {{count}} files': 'Läser {{count}} filer',
  'Edited {{count}} file': 'Redigerade {{count}} fil',
  'Edited {{count}} files': 'Redigerade {{count}} filer',
  'Editing {{count}} file': 'Redigerar {{count}} fil',
  'Editing {{count}} files': 'Redigerar {{count}} filer',
  'Wrote {{count}} file': 'Skrev {{count}} fil',
  'Wrote {{count}} files': 'Skrev {{count}} filer',
  'Writing {{count}} file': 'Skriver {{count}} fil',
  'Writing {{count}} files': 'Skriver {{count}} filer',
  'Searched {{count}} pattern': 'Sökte efter {{count}} mönster',
  'Searched {{count}} patterns': 'Sökte efter {{count}} mönster',
  'Searching {{count}} pattern': 'Söker efter {{count}} mönster',
  'Searching {{count}} patterns': 'Söker efter {{count}} mönster',
  'Listed {{count}} directory': 'Listade {{count}} katalog',
  'Listed {{count}} directories': 'Listade {{count}} kataloger',
  'Listing {{count}} directory': 'Listar {{count}} katalog',
  'Listing {{count}} directories': 'Listar {{count}} kataloger',
  'Ran {{count}} command': 'Körde {{count}} kommando',
  'Ran {{count}} commands': 'Körde {{count}} kommandon',
  'Running {{count}} command': 'Kör {{count}} kommando',
  'Running {{count}} commands': 'Kör {{count}} kommandon',
  'Ran {{count}} agent': 'Körde {{count}} agent',
  'Ran {{count}} agents': 'Körde {{count}} agenter',
  'Running {{count}} agent': 'Kör {{count}} agent',
  'Running {{count}} agents': 'Kör {{count}} agenter',
  'Used {{count}} tool': 'Använde {{count}} verktyg',
  'Used {{count}} tools': 'Använde {{count}} verktyg',
  'Using {{count}} tool': 'Använder {{count}} verktyg',
  'Using {{count}} tools': 'Använder {{count}} verktyg',
  'Enter to select, ↑↓ to navigate, Esc to close':
    'Enter välj, ↑↓ navigera, Esc stäng',
  'Esc to go back': 'Esc tillbaka',
  'Enter to confirm, Esc to cancel': 'Enter bekräfta, Esc avbryt',
  'Enter to select, ↑↓ to navigate, Esc to go back':
    'Enter välj, ↑↓ navigera, Esc tillbaka',
  'Enter to submit, Esc to go back': 'Enter skicka, Esc tillbaka',
  'Invalid step: {{step}}': 'Ogiltigt steg: {{step}}',
  'No subagents found.': 'Inga underagenter hittades.',
  "Use '/agents create' to create your first subagent.":
    "Använd '/agents create' för att skapa din första underagent.",
  '(built-in)': '(inbyggd)',
  '(overridden by project level agent)': '(åsidosatt av agent på projektnivå)',
  'Project Level ({{path}})': 'Projektnivå ({{path}})',
  'User Level ({{path}})': 'Användarnivå ({{path}})',
  'Built-in Agents': 'Inbyggda agenter',
  'Extension Agents': 'Tilläggsagenter',
  'Using: {{count}} agents': 'Använder agenter: {{count}}',
  'View Agent': 'Visa agent',
  'Edit Agent': 'Redigera agent',
  'Delete Agent': 'Ta bort agent',
  Back: 'Tillbaka',
  'No agent selected': 'Ingen agent vald',
  'File Path: ': 'Filsökväg: ',
  'Tools: ': 'Verktyg: ',
  'Color: ': 'Färg: ',
  'Description:': 'Beskrivning:',
  'System Prompt:': 'Systemprompt:',
  'Open in editor': 'Öppna i redigerare',
  'Edit tools': 'Redigera verktyg',
  'Edit color': 'Redigera färg',
  '✗ Error:': '✗ Fel:',
  'Are you sure you want to delete agent "{{name}}"?':
    'Vill du ta bort agenten "{{name}}"?',
  // ============================================================================
  // Agents - Creation Wizard
  // ============================================================================
  'Project Level (.qwen/agents/)': 'Projektnivå (.qwen/agents/)',
  'User Level (~/.qwen/agents/)': 'Användarnivå (~/.qwen/agents/)',
  '✓ Subagent Created Successfully!': '✓ Underagenten skapades!',
  'Subagent "{{name}}" has been saved to {{level}} level.':
    'Underagenten "{{name}}" har sparats på nivån {{level}}.',
  'Name: ': 'Namn: ',
  'Location: ': 'Plats: ',
  '✗ Error saving subagent:': '✗ Fel vid sparande av underagent:',
  'Warnings:': 'Varningar:',
  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent':
    'Namnet "{{name}}" finns redan på nivån {{level}} — befintlig underagent skrivs över',
  'Name "{{name}}" exists at user level - project level will take precedence':
    'Namnet "{{name}}" finns på användarnivå — projektnivå har företräde',
  'Name "{{name}}" exists at project level - existing subagent will take precedence':
    'Namnet "{{name}}" finns på projektnivå — befintlig underagent har företräde',
  'Description is over {{length}} characters':
    'Beskrivningen är längre än {{length}} tecken',
  'System prompt is over {{length}} characters':
    'Systemprompten är längre än {{length}} tecken',
  // Agents - Creation Wizard Steps
  'Step {{n}}: Choose Location': 'Steg {{n}}: Välj plats',
  'Step {{n}}: Choose Generation Method': 'Steg {{n}}: Välj genereringsmetod',
  'Generate with Qwen Code (Recommended)':
    'Generera med Qwen Code (rekommenderas)',
  'Manual Creation': 'Manuellt skapande',
  'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)':
    'Beskriv vad den här underagenten ska göra och när den ska användas. (Var utförlig för bästa resultat)',
  'e.g., Expert code reviewer that reviews code based on best practices...':
    't.ex. Expert på kodgranskning som granskar kod utifrån bästa praxis...',
  'Generating subagent configuration...':
    'Genererar konfiguration för underagent...',
  'Failed to generate subagent: {{error}}':
    'Kunde inte generera underagent: {{error}}',
  'Step {{n}}: Describe Your Subagent': 'Steg {{n}}: Beskriv din underagent',
  'Step {{n}}: Enter Subagent Name': 'Steg {{n}}: Ange namn på underagent',
  'Step {{n}}: Enter System Prompt': 'Steg {{n}}: Ange systemprompt',
  'Step {{n}}: Enter Description': 'Steg {{n}}: Ange beskrivning',
  // Agents - Tool Selection
  'Step {{n}}: Select Tools': 'Steg {{n}}: Välj verktyg',
  'All Tools (Default)': 'Alla verktyg (standard)',
  'All Tools': 'Alla verktyg',
  'Read-only Tools': 'Skrivskyddade verktyg',
  'Read & Edit Tools': 'Läs- och redigeringsverktyg',
  'Read & Edit & Execution Tools': 'Läs-, redigerings- och körningsverktyg',
  'All tools selected, including MCP tools':
    'Alla verktyg valda, inklusive MCP-verktyg',
  'Selected tools:': 'Valda verktyg:',
  'Read-only tools:': 'Skrivskyddade verktyg:',
  'Edit tools:': 'Redigeringsverktyg:',
  'Execution tools:': 'Körningsverktyg:',
  'Step {{n}}: Choose Background Color': 'Steg {{n}}: Välj bakgrundsfärg',
  'Step {{n}}: Confirm and Save': 'Steg {{n}}: Bekräfta och spara',
  // Agents - Navigation & Instructions
  'Esc to cancel': 'Esc avbryt',
  'Press Enter to save, e to save and edit, Esc to go back':
    'Tryck på Enter för att spara, e för att spara och redigera, Esc för att gå tillbaka',
  'Press Enter to continue, {{navigation}}Esc to {{action}}':
    'Tryck på Enter för att fortsätta, {{navigation}}Esc för att {{action}}',
  cancel: 'avbryta',
  'go back': 'gå tillbaka',
  '↑↓ to navigate, ': '↑↓ navigera, ',
  'Enter a clear, unique name for this subagent.':
    'Ange ett tydligt, unikt namn för den här underagenten.',
  'e.g., Code Reviewer': 't.ex. Kodgranskare',
  'Name cannot be empty.': 'Namnet får inte vara tomt.',
  "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.":
    'Skriv den systemprompt som definierar hur den här underagenten beter sig. Var utförlig för bästa resultat.',
  'e.g., You are an expert code reviewer...':
    't.ex. Du är en expert på kodgranskning...',
  'System prompt cannot be empty.': 'Systemprompten får inte vara tom.',
  'Describe when and how this subagent should be used.':
    'Beskriv när och hur den här underagenten ska användas.',
  'e.g., Reviews code for best practices and potential bugs.':
    't.ex. Granskar kod utifrån bästa praxis och eventuella buggar.',
  'Description cannot be empty.': 'Beskrivningen får inte vara tom.',
  'Failed to launch editor: {{error}}':
    'Kunde inte starta redigeraren: {{error}}',
  'Failed to save and edit subagent: {{error}}':
    'Kunde inte spara och redigera underagenten: {{error}}',

  // ============================================================================
  // Extensions - Management Dialog
  // ============================================================================
  'Manage Extensions': 'Hantera tillägg',
  'Extension Details': 'Detaljer för tillägg',
  'View Extension': 'Visa tillägg',
  'Update Extension': 'Uppdatera tillägg',
  'Disable Extension': 'Inaktivera tillägg',
  'Enable Extension': 'Aktivera tillägg',
  'Uninstall Extension': 'Avinstallera tillägg',
  'Select Scope': 'Välj omfång',
  'User Scope': 'Användaromfång',
  'Workspace Scope': 'Arbetsyteomfång',
  'No extensions found.': 'Inga tillägg hittades.',
  'Updating...': 'Uppdaterar...',
  Unknown: 'Okänd',
  Error: 'Fel',
  'Stopped because': 'Stoppades eftersom',
  'Version:': 'Version:',
  'Status:': 'Status:',
  'Key:': 'Nyckel:',
  'Mute:': 'Tystad:',
  'Health:': 'Hälsa:',
  'Are you sure you want to uninstall extension "{{name}}"?':
    'Vill du avinstallera tillägget "{{name}}"?',
  'This action cannot be undone.': 'Den här åtgärden kan inte ångras.',
  'Extension "{{name}}" updated successfully.':
    'Tillägget "{{name}}" uppdaterades.',
  // Extension dialog - missing keys
  'Name:': 'Namn:',
  'MCP Servers:': 'MCP-servrar:',
  'Settings:': 'Inställningar:',
  active: 'aktiv',
  disabled: 'inaktiverad',
  enabled: 'aktiverad',
  'disabled (bare mode)': 'inaktiverad (minimalt läge)',
  'disabled (safe mode)': 'inaktiverad (säkert läge)',
  'disabled (disableAllHooks)': 'inaktiverad (disableAllHooks)',
  'disabled (not approved)': 'inaktiverad (ej godkänd)',
  'disabled (rejected)': 'inaktiverad (avvisad)',
  'disabled (folder not trusted)': 'inaktiverad (mappen är inte betrodd)',
  'disabled (persistently disabled in settings)':
    'inaktiverad (permanent inaktiverad i inställningarna)',
  'disabled (turned off for this session)':
    'inaktiverad (avstängd för den här sessionen)',
  'disabled (auto-muted after repeated failures)':
    'inaktiverad (automatiskt tystad efter upprepade fel)',
  'View Details': 'Visa detaljer',
  'Update failed:': 'Uppdateringen misslyckades:',
  'Updating {{name}}...': 'Uppdaterar {{name}}...',
  'Update complete!': 'Uppdateringen är klar!',
  'User (global)': 'Användare (globalt)',
  'Workspace (project-specific)': 'Arbetsyta (projektspecifikt)',
  'Disable "{{name}}" - Select Scope': 'Inaktivera "{{name}}" – välj omfång',
  'Enable "{{name}}" - Select Scope': 'Aktivera "{{name}}" – välj omfång',
  'No extension selected': 'Inget tillägg valt',
  '{{count}} extensions installed': 'Installerade tillägg: {{count}}',
  "Use '/extensions install' to install your first extension.":
    "Använd '/extensions install' för att installera ditt första tillägg.",
  // Update status values
  'up to date': 'uppdaterad',
  'update available': 'uppdatering tillgänglig',
  'checking...': 'kontrollerar...',
  'not updatable': 'kan inte uppdateras',
  error: 'fel',

  // ============================================================================
  // Commands - General (continued)
  // ============================================================================
  'View and edit Qwen Code settings':
    'Visa och redigera inställningarna i Qwen Code',
  Settings: 'Inställningar',
  'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.':
    'Starta om Qwen Code för att se ändringarna. Tryck på r för att avsluta och tillämpa ändringarna nu.',
  // ============================================================================
  // Settings Labels
  // ============================================================================
  'Tool Mode': 'Verktygsläge',
  'Call tools directly, run each exec in a fresh JavaScript sandbox, or keep JavaScript bindings across exec calls in the main session. Safe and bare modes use direct tools.':
    'Anropa verktyg direkt, kör varje exec i en ny JavaScript-sandlåda eller behåll JavaScript-bindningar mellan exec-anrop i huvudsessionen. Säkert och minimalt läge använder direkta verktyg.',
  Direct: 'Direkt',
  'Code Mode': 'Kodläge',
  'Persistent REPL': 'Beständig REPL',
  'Mods (Experimental)': 'Mods (experimentellt)',
  'Enable experimental Mods from enabled extensions in trusted local terminal, headless and ACP sessions. Restart required.':
    'Aktivera experimentella Mods från aktiverade tillägg i betrodda lokala terminal-, headless- och ACP-sessioner. Omstart krävs.',
  'Vim Mode': 'Vim-läge',
  'Attribution: commit': 'Attribuering: commit',
  'Terminal Bell Notification': 'Ljudsignal i terminalen',
  'Enable Usage Statistics': 'Aktivera användningsstatistik',
  Theme: 'Tema',
  'Preferred Editor': 'Föredragen redigerare',
  'Auto-connect to IDE': 'Anslut automatiskt till IDE',
  'Debug Keystroke Logging': 'Felsökningslogg för tangenttryckningar',
  'Language: UI': 'Språk: gränssnitt',
  'Language: Model': 'Språk: modell',
  'Language: Display Translation': 'Språk: visningsöversättning',
  'Output Format': 'Utdataformat',
  'Hide Window Title': 'Dölj fönstertitel',
  'Show Status in Title': 'Visa status i fönstertiteln',
  'Hide Tips': 'Dölj tips',
  'Show Tool Call Arguments': 'Visa argument för verktygsanrop',
  'Show Line Numbers in Code': 'Visa radnummer i kod',
  'Show Citations': 'Visa källhänvisningar',
  'Custom Witty Phrases': 'Egna kvicka fraser',
  'Show Welcome Back Dialog': 'Visa välkommen tillbaka-dialogrutan',
  'Enable User Feedback': 'Aktivera användaråterkoppling',
  'How is Qwen doing this session? (optional)':
    'Hur sköter sig Qwen under den här sessionen? (valfritt)',
  Bad: 'Dåligt',
  Fine: 'Okej',
  Good: 'Bra',
  Dismiss: 'Stäng',
  'Screen Reader Mode': 'Skärmläsarläge',
  'Max Session Turns': 'Max antal sessionsomgångar',
  'Skip Next Speaker Check': 'Hoppa över kontroll av nästa talare',
  'Skip Startup Context': 'Hoppa över startkontext',
  'Enable OpenAI Logging': 'Aktivera OpenAI-loggning',
  'OpenAI Logging Directory': 'Loggkatalog för OpenAI',
  Timeout: 'Tidsgräns',
  'Max Retries': 'Max antal återförsök',
  'Load Memory From Include Directories':
    'Läs in minne från inkluderade kataloger',
  'Respect .gitignore': 'Följ .gitignore',
  'Respect .qwenignore': 'Följ .qwenignore',
  'Enable Recursive File Search': 'Aktivera rekursiv filsökning',
  'Interactive Shell (PTY)': 'Interaktivt skal (PTY)',
  'Show Color': 'Visa färg',
  'Auto Accept': 'Godkänn automatiskt',
  'Use Ripgrep': 'Använd Ripgrep',
  'Use Builtin Ripgrep': 'Använd inbyggd Ripgrep',
  'Tool Output Truncation Threshold':
    'Tröskelvärde för avkortning av verktygsutdata',
  'Tool Output Truncation Lines':
    'Antal rader vid avkortning av verktygsutdata',
  'Folder Trust': 'Mappförtroende',
  'Tool Schema Compliance': 'Efterlevnad av verktygsschema',
  Unset: 'Ej angiven',
  // Settings enum options
  'Auto (detect from system)': 'Automatiskt (identifiera från systemet)',
  'Auto (follow user input)': 'Automatiskt (följ användarens inmatning)',
  'Auto (detect terminal theme)': 'Automatiskt (identifiera terminaltema)',
  Auto: 'Automatiskt',
  Text: 'Text',
  JSON: 'JSON',
  Plan: 'Planering',
  'Ask permissions': 'Fråga om behörighet',
  'Auto Edit': 'Autoredigera',
  YOLO: 'YOLO',
  'toggle vim mode on/off': 'slå på eller av Vim-läge',
  'Show usage statistics dashboard.': 'Visa översikt för användningsstatistik.',
  'Show model-specific usage statistics.':
    'Visa modellspecifik användningsstatistik.',
  'Show tool-specific usage statistics.':
    'Visa verktygsspecifik användningsstatistik.',
  'Show skill-specific usage statistics.':
    'Visa färdighetsspecifik användningsstatistik.',
  'Show daily token usage statistics.':
    'Visa daglig statistik över tokenanvändning.',
  'Show monthly token usage statistics.':
    'Visa månatlig statistik över tokenanvändning.',
  'Export token usage statistics to CSV or JSON.':
    'Exportera statistik över tokenanvändning till CSV eller JSON.',
  'No usage data.': 'Ingen användningsdata.',
  '{{label}}: {{tokens}} tokens ({{requests}} requests)':
    '{{label}}: {{tokens}} tokens (förfrågningar: {{requests}})',
  'Daily token usage for {{value}}': 'Daglig tokenanvändning för {{value}}',
  'Monthly token usage for {{value}}': 'Månatlig tokenanvändning för {{value}}',
  'Total: {{tokens}} tokens': 'Totalt: {{tokens}} tokens',
  'Requests: {{requests}}': 'Förfrågningar: {{requests}}',
  'Breakdown:': 'Fördelning:',
  'Input: {{tokens}}': 'Indata: {{tokens}}',
  'Output: {{tokens}}': 'Utdata: {{tokens}}',
  'Cached (included in Input): {{tokens}}':
    'Cachat (ingår i indata): {{tokens}}',
  'Thoughts: {{tokens}}': 'Resonemang: {{tokens}}',
  'By model:': 'Per modell:',
  'By auth type:': 'Per autentiseringstyp:',
  'By model/auth type:': 'Per modell/autentiseringstyp:',
  'By source:': 'Per källa:',
  'Failed to load token usage stats: {{error}}':
    'Kunde inte läsa in statistik över tokenanvändning: {{error}}',
  'Expected --format csv or --format json.':
    'Förväntade --format csv eller --format json.',
  'Expected a file path after --output.':
    'Förväntade en filsökväg efter --output.',
  'Unexpected argument: {{argument}}': 'Oväntat argument: {{argument}}',
  'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]':
    'Användning: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
  'Token usage export path must be within the project working directory.':
    'Exportsökvägen för tokenanvändning måste ligga inom projektets arbetskatalog.',
  'Export target does not exist: {{path}}': 'Exportmålet finns inte: {{path}}',
  'Cannot resolve export path within the working directory.':
    'Kan inte matcha exportsökvägen inom arbetskatalogen.',
  'Could not create a temporary export file.':
    'Kunde inte skapa en temporär exportfil.',
  'Token usage exported to {{format}}: {{path}}':
    'Tokenanvändning exporterades till {{format}}: {{path}}',
  'Failed to export token usage stats: {{error}}':
    'Kunde inte exportera statistik över tokenanvändning: {{error}}',
  'Unclosed quote in arguments.': 'Oavslutat citattecken i argumenten.',
  'Note: generation timing (TTFT/TPS) belongs to generation metrics.':
    'Obs: genereringstider (TTFT/TPS) hör till genereringsmått.',
  'exit the cli': 'avsluta CLI',
  'Manage workspace directories': 'Hantera arbetsytans kataloger',
  'Add directories to the workspace. Use comma to separate multiple paths':
    'Lägg till kataloger i arbetsytan. Använd kommatecken för att separera flera sökvägar',
  'Show all directories in the workspace': 'Visa alla kataloger i arbetsytan',
  'set external editor preference': 'välj föredragen extern redigerare',
  'Select Editor': 'Välj redigerare',
  'Editor Preference': 'Redigerarinställning',
  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.':
    'Dessa redigerare stöds för närvarande. Observera att vissa redigerare inte kan användas i sandlådeläge.',
  'Your preferred editor is:': 'Din föredragna redigerare är:',
  'Manage extensions': 'Hantera tillägg',
  'Manage installed extensions': 'Hantera installerade tillägg',
  'Disable an extension': 'Inaktivera ett tillägg',
  'Enable an extension': 'Aktivera ett tillägg',
  'Install an extension from a git repo or local path':
    'Installera ett tillägg från ett Git-arkiv eller en lokal sökväg',
  'Uninstall an extension': 'Avinstallera ett tillägg',
  'No extensions installed.': 'Inga tillägg är installerade.',
  'Extension "{{name}}" not found.': 'Tillägget "{{name}}" hittades inte.',
  'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).':
    'Omfånget där tillägget ska installeras: "user" (globalt, standard) eller "project" (endast aktuell arbetsyta).',
  'Extension "{{name}}" installed successfully and enabled for the current workspace.':
    'Tillägget "{{name}}" installerades och aktiverades för aktuell arbetsyta.',
  'Marketplace "{{name}}" not found.':
    'Marknadsplatsen "{{name}}" hittades inte.',
  'No marketplace sources added yet.':
    'Inga marknadsplatskällor har lagts till ännu.',
  'No marketplaces added yet.': 'Inga marknadsplatser har lagts till ännu.',
  'Adds a marketplace source (Claude format).':
    'Lägger till en marknadsplatskälla (Claude-format).',
  'The marketplace source to add: owner/repo (GitHub), a git or https URL, or a local path.':
    'Marknadsplatskällan som ska läggas till: owner/repo (GitHub), en git- eller https-URL, eller en lokal sökväg.',
  'Removes a marketplace source.': 'Tar bort en marknadsplatskälla.',
  'The name of the marketplace to remove.':
    'Namnet på marknadsplatsen som ska tas bort.',
  'Lists configured marketplace sources.':
    'Listar konfigurerade marknadsplatskällor.',
  'Re-fetches a marketplace source and its plugin listing.':
    'Hämtar om en marknadsplatskälla och dess lista över tillägg.',
  'The name of the marketplace to update.':
    'Namnet på marknadsplatsen som ska uppdateras.',
  'Manage marketplace sources for discovering extensions.':
    'Hantera marknadsplatskällor för att upptäcka tillägg.',
  'You need at least one command before continuing.':
    'Du måste ange minst ett kommando innan du fortsätter.',
  'No extensions to update.': 'Inga tillägg att uppdatera.',
  'Usage: /extensions install <source>':
    'Användning: /extensions install <source>',
  'Installing extension from "{{source}}"...':
    'Installerar tillägg från "{{source}}"...',
  'Extension "{{name}}" installed successfully.':
    'Tillägget "{{name}}" installerades.',
  'Failed to install extension from "{{source}}": {{error}}':
    'Kunde inte installera tillägg från "{{source}}": {{error}}',
  'Do you want to continue? [Y/n]: ': 'Vill du fortsätta? [Y/n]: ',
  'Do you want to continue?': 'Vill du fortsätta?',
  'Installing extension "{{name}}".': 'Installerar tillägget "{{name}}".',
  '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**':
    '**Tillägg kan medföra oväntat beteende. Kontrollera att du har granskat tilläggets källa och litar på upphovspersonen.**',
  'This extension will run the following MCP servers:':
    'Det här tillägget kommer att köra följande MCP-servrar:',
  local: 'lokal',
  remote: 'fjärr',
  'This extension will add the following commands: {{commands}}.':
    'Det här tillägget lägger till följande kommandon: {{commands}}.',
  'This extension will append info to your QWEN.md context using {{fileName}}':
    'Det här tillägget lägger till information i din QWEN.md-kontext via {{fileName}}',
  'This extension will install the following skills:':
    'Det här tillägget installerar följande färdigheter:',
  'This extension will install the following subagents:':
    'Det här tillägget installerar följande underagenter:',
  'This extension will install the following workflows (JavaScript scripts that can start subagents):':
    'Det här tillägget installerar följande arbetsflöden (JavaScript-skript som kan starta underagenter):',
  'These workflow scripts changed since the installed version: {{names}}.':
    'Dessa arbetsflödesskript har ändrats sedan den installerade versionen: {{names}}.',
  'Installation cancelled for "{{name}}".':
    'Installationen avbröts för "{{name}}".',
  'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.':
    'Du installerar ett tillägg från {{originSource}}. Vissa funktioner kanske inte fungerar helt felfritt i Qwen Code.',
  '--ref and --auto-update are not applicable for marketplace extensions.':
    '--ref och --auto-update gäller inte för marknadsplatstillägg.',
  'Extension "{{name}}" installed successfully and enabled.':
    'Tillägget "{{name}}" installerades och aktiverades.',
  'The github URL, local path, or marketplace source (marketplace-url:plugin-name) of the extension to install.':
    'GitHub-URL, lokal sökväg eller marknadsplatskälla (marketplace-url:plugin-name) för tillägget som ska installeras.',
  'The git ref to install from.': 'Git-referensen att installera från.',
  '--registry is only applicable for npm extensions.':
    '--registry gäller endast för npm-tillägg.',
  'Custom npm registry URL (only for npm extensions).':
    'Anpassad URL till npm-register (endast för npm-tillägg).',
  '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).':
    '--ref gäller inte för npm-tillägg. Använd suffixet @version i stället (t.ex. @scope/package@1.2.0).',
  'Installs an extension from a git repository URL, local path, scoped npm package (@scope/name), or claude marketplace (marketplace-url:plugin-name).':
    'Installerar ett tillägg från en Git-arkiv-URL, lokal sökväg, scoped npm-paket (@scope/name) eller marknadsplatsen för Claude (marketplace-url:plugin-name).',
  Description: 'Beskrivning',
  'Delete Session': 'Ta bort session',
  'Enable auto-update for this extension.':
    'Aktivera automatisk uppdatering för det här tillägget.',
  'Enable pre-release versions for this extension.':
    'Aktivera förhandsversioner för det här tillägget.',
  'Acknowledge the security risks of installing an extension and skip the confirmation prompt.':
    'Bekräfta säkerhetsriskerna med att installera ett tillägg och hoppa över bekräftelsefrågan.',
  'The source argument must be provided.': 'Källargumentet måste anges.',
  'Extension "{{name}}" successfully uninstalled.':
    'Tillägget "{{name}}" avinstallerades.',
  'Uninstalls an extension.': 'Avinstallerar ett tillägg.',
  'The name or source path of the extension to uninstall.':
    'Namnet eller källsökvägen för tillägget som ska avinstalleras.',
  'Please include the name of the extension to uninstall as a positional argument.':
    'Ange namnet på tillägget som ska avinstalleras som ett positionsargument.',
  'Enables an extension.': 'Aktiverar ett tillägg.',
  'The name of the extension to enable.':
    'Namnet på tillägget som ska aktiveras.',
  'The scope to enable the extension in. If not set, will be enabled in all scopes.':
    'Omfånget där tillägget ska aktiveras. Om inget anges aktiveras det i alla omfång.',
  'Extension "{{name}}" successfully enabled for scope "{{scope}}".':
    'Tillägget "{{name}}" aktiverades för omfånget "{{scope}}".',
  'Extension "{{name}}" successfully enabled in all scopes.':
    'Tillägget "{{name}}" aktiverades i alla omfång.',
  'Invalid scope: {{scope}}. Please use one of {{scopes}}.':
    'Ogiltigt omfång: {{scope}}. Använd något av: {{scopes}}.',
  'Disables an extension.': 'Inaktiverar ett tillägg.',
  'The name of the extension to disable.':
    'Namnet på tillägget som ska inaktiveras.',
  'The scope to disable the extension in.':
    'Omfånget där tillägget ska inaktiveras.',
  'Extension "{{name}}" successfully disabled for scope "{{scope}}".':
    'Tillägget "{{name}}" inaktiverades för omfånget "{{scope}}".',
  'Extension "{{name}}" successfully updated: {{oldVersion}} → {{newVersion}}.':
    'Tillägget "{{name}}" uppdaterades: {{oldVersion}} → {{newVersion}}.',
  'Unable to install extension "{{name}}" due to missing install metadata':
    'Kunde inte installera tillägget "{{name}}" på grund av saknade installationsmetadata',
  'Extension "{{name}}" is already up to date.':
    'Tillägget "{{name}}" är redan uppdaterat.',
  'Updates all extensions or a named extension to the latest version.':
    'Uppdaterar alla tillägg eller ett angivet tillägg till den senaste versionen.',
  'Update all extensions.': 'Uppdatera alla tillägg.',
  'The name of the extension to update.':
    'Namnet på tillägget som ska uppdateras.',
  'Either an extension name or --all must be provided':
    'Antingen ett tilläggsnamn eller --all måste anges',
  'List installed extensions': 'Lista installerade tillägg',
  'Lists installed extensions.': 'Listar installerade tillägg.',
  'Path:': 'Sökväg:',
  'Source:': 'Källa:',
  'Type:': 'Typ:',
  'Ref:': 'Referens:',
  'Release tag:': 'Versionstagg:',
  'Enabled (User):': 'Aktiverat (användare):',
  'Enabled (Workspace):': 'Aktiverat (arbetsyta):',
  'Workspaces:': 'Arbetsytor:',
  'Include versioned extensions bound only to other workspaces.':
    'Inkludera versionshanterade tillägg som endast är bundna till andra arbetsytor.',
  'No extensions active in this workspace. Use --all to see all installed versions.':
    'Inga tillägg är aktiva i den här arbetsytan. Använd --all för att se alla installerade versioner.',
  'Removes unreferenced versioned extensions.':
    'Tar bort oanvända versionshanterade tillägg.',
  'Show what would be pruned without modifying disk or store state.':
    'Visa vad som skulle rensas utan att ändra filer på disk eller lagringsstatus.',
  'Drop version bindings whose workspace directory no longer exists on disk before pruning.':
    'Ta bort versionsbindningar vars arbetsytekatalog inte längre finns på disk före rensning.',
  'No unused extension versions to prune.':
    'Inga oanvända tilläggsversioner att rensa.',
  'Would prune {{count}} stale workspace reference(s).':
    'Skulle rensa {{count}} inaktuell(a) arbetsytereferens(er).',
  'Pruned {{count}} stale workspace reference(s).':
    'Rensade {{count}} inaktuell(a) arbetsytereferens(er).',
  'Would prune {{name}} ({{slot}}) at {{directory}}':
    'Skulle rensa {{name}} ({{slot}}) i {{directory}}',
  'Pruned {{name}} ({{slot}}) at {{directory}}':
    'Rensade {{name}} ({{slot}}) i {{directory}}',
  'Version slot shown by extensions list --all, or "primary" for the global install.':
    'Versionsplats som visas av extensions list --all, eller "primary" för den globala installationen.',
  'Extension "{{name}}" matching slot "{{slot}}" not found.':
    'Tillägget "{{name}}" som matchar platsen "{{slot}}" hittades inte.',
  'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.':
    'Flera tillägg matchar "{{name}}" och platsen "{{slot}}". Ange tilläggets namn.',
  'Install a new version of "{{name}}" with --scope workspace to switch this workspace to it.':
    'Installera en ny version av "{{name}}" med --scope workspace för att byta den här arbetsytan till den.',
  'Context files:': 'Kontextfiler:',
  'Skills:': 'Färdigheter:',
  'Agents:': 'Agenter:',
  'Workflows:': 'Arbetsflöden:',
  'MCP servers:': 'MCP-servrar:',
  'Link extension failed to install.': 'Länkat tillägg kunde inte installeras.',
  'Extension "{{name}}" linked successfully and enabled.':
    'Tillägget "{{name}}" länkades och aktiverades.',
  'Links an extension from a local path. Updates made to the local path will always be reflected.':
    'Länkar ett tillägg från en lokal sökväg. Ändringar på den lokala sökvägen slår alltid igenom direkt.',
  'The name of the extension to link.': 'Namnet på tillägget som ska länkas.',
  'Set a specific setting for an extension.':
    'Ange en specifik inställning för ett tillägg.',
  'Name of the extension to configure.':
    'Namn på tillägget som ska konfigureras.',
  'The setting to configure (name or env var).':
    'Inställningen som ska konfigureras (namn eller miljövariabel).',
  'The scope to set the setting in.': 'Omfånget där inställningen ska sparas.',
  'List all settings for an extension.':
    'Lista alla inställningar för ett tillägg.',
  'Name of the extension.': 'Namn på tillägget.',
  'Extension "{{name}}" has no settings to configure.':
    'Tillägget "{{name}}" har inga inställningar att konfigurera.',
  'Settings for "{{name}}":': 'Inställningar för "{{name}}":',
  '(workspace)': '(arbetsyta)',
  '(workspace default)': '(standard för arbetsyta)',
  '(user)': '(användare)',
  '[not set]': '[ej angiven]',
  '[value stored in keychain]': '[värdet lagras i nyckelringen]',
  'Value:': 'Värde:',
  'Manage extension settings': 'Hantera tilläggsinställningar',
  'Manage extension settings.': 'Hantera tilläggsinställningar.',
  'You need to specify a command (set or list).':
    'Du måste ange ett kommando (set eller list).',
  // ============================================================================
  // Plugin Choice / Marketplace
  // ============================================================================
  'No plugins available in this marketplace.':
    'Inga tillägg är tillgängliga på den här marknadsplatsen.',
  'Select a plugin to install from marketplace "{{name}}":':
    'Välj ett tillägg att installera från marknadsplatsen "{{name}}":',
  'Plugin selection cancelled.': 'Val av tillägg avbröts.',
  'Select a plugin from "{{name}}"': 'Välj ett tillägg från "{{name}}"',
  'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel':
    'Använd ↑↓ eller j/k för att navigera, Enter för att välja, Escape för att avbryta',
  '{{count}} more above': '{{count}} till ovanför',
  '{{count}} more below': '{{count}} till nedanför',
  'manage IDE integration': 'hantera IDE-integration',
  'check status of IDE integration': 'kontrollera status för IDE-integration',
  'install required IDE companion for {{ideName}}':
    'installera nödvändigt IDE-tillägg för {{ideName}}',
  'enable IDE integration': 'aktivera IDE-integration',
  'disable IDE integration': 'inaktivera IDE-integration',
  'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.':
    'IDE-integration stöds inte i din nuvarande miljö. För att använda funktionen kör du Qwen Code i en av dessa IDE-miljöer som stöds: VS Code eller varianter av VS Code.',
  'Set up GitHub Actions': 'Konfigurera GitHub Actions',
  'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)':
    'Konfigurera kortkommandon i terminalen för flerradsinmatning (VS Code, Cursor, Windsurf, Trae)',
  'Please restart your terminal for the changes to take effect.':
    'Starta om terminalen för att ändringarna ska träda i kraft.',
  'Failed to configure terminal: {{error}}':
    'Kunde inte konfigurera terminalen: {{error}}',
  'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.':
    'Kunde inte fastställa konfigurationssökvägen för {{terminalName}} i Windows: miljövariabeln APPDATA är inte angiven.',
  '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.':
    'Filen keybindings.json för {{terminalName}} finns, men är inte en giltig JSON-array. Korrigera filen manuellt eller ta bort den för att tillåta automatisk konfiguration.',
  'File: {{file}}': 'Fil: {{file}}',
  'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.':
    'Kunde inte tolka keybindings.json för {{terminalName}}. Filen innehåller ogiltig JSON. Korrigera filen manuellt eller ta bort den för att tillåta automatisk konfiguration.',
  'Error: {{error}}': 'Fel: {{error}}',
  'Shift+Enter binding already exists': 'Kortkommandot Skift+Enter finns redan',
  'Ctrl+Enter binding already exists': 'Kortkommandot Ctrl+Enter finns redan',
  'Existing keybindings detected. Will not modify to avoid conflicts.':
    'Befintliga kortkommandon upptäcktes. Ändrar inte filen för att undvika konflikter.',
  'Please check and modify manually if needed: {{file}}':
    'Kontrollera och ändra manuellt vid behov: {{file}}',
  'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.':
    'Lade till kortkommandona Skift+Enter och Ctrl+Enter i {{terminalName}}.',
  'Modified: {{file}}': 'Ändrad: {{file}}',
  '{{terminalName}} keybindings already configured.':
    'Kortkommandona för {{terminalName}} är redan konfigurerade.',
  'Failed to configure {{terminalName}}.':
    'Kunde inte konfigurera {{terminalName}}.',
  'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).':
    'Din terminal är redan konfigurerad för bästa upplevelse med flerradsinmatning (Skift+Enter och Ctrl+Enter).',
  // ============================================================================
  // Commands - Hooks
  // ============================================================================
  'Manage Qwen Code hooks': 'Hantera hooks i Qwen Code',
  'List all configured hooks': 'Lista alla konfigurerade hooks',
  'No hooks were loaded.': 'Inga hooks lästes in.',
  'skipped (invalid args)': 'överhoppad (ogiltiga argument)',
  // Hooks - Dialog
  Hooks: 'Hooks',
  'A hook stopped the turn: {{reason}}':
    'En hook stoppade omgången: {{reason}}',
  'Loading hooks...': 'Läser in hooks...',
  'Error loading hooks:': 'Fel vid inläsning av hooks:',
  'Press Escape to close': 'Tryck på Escape för att stänga',
  'Press Escape, Ctrl+C, or Ctrl+D to cancel':
    'Tryck på Escape, Ctrl+C eller Ctrl+D för att avbryta',
  'Press Space, Enter, or Escape to dismiss':
    'Tryck på Mellanslag, Enter eller Escape för att stänga',
  'No hook selected': 'Ingen hook vald',
  // Hooks - List Step
  'No hook events found.': 'Inga hook-händelser hittades.',
  '{{count}} hook configured': '{{count}} hook konfigurerad',
  '{{count}} hooks configured': '{{count}} hooks konfigurerade',
  'Reopen this menu to reload hook definitions.':
    'Öppna menyn igen för att läsa in hook-definitioner på nytt.',
  'Hook controls and HTTP security settings require a restart.':
    'Hook-kontroller och HTTP-säkerhetsinställningar kräver omstart.',
  'Failed to reload hook definitions: {{error}}':
    'Kunde inte läsa in hook-definitioner på nytt: {{error}}',
  'Enter to select · Esc to cancel': 'Enter välj · Esc avbryt',
  // Hooks - Detail Step
  'Exit codes:': 'Slutkoder:',
  'Configured hooks:': 'Konfigurerade hooks:',
  'No hooks configured for this event.':
    'Inga hooks är konfigurerade för den här händelsen.',
  'To add hooks, edit settings.json directly or ask Qwen.':
    'Om du vill lägga till hooks kan du redigera settings.json direkt eller be Qwen om hjälp.',
  'Enter to select · Esc to go back': 'Enter välj · Esc tillbaka',
  // Hooks - Config Detail Step
  'Hook details': 'Hook-detaljer',
  'Event:': 'Händelse:',
  'Extension:': 'Tillägg:',
  'Desc:': 'Beskrivning:',
  'No hook config selected': 'Ingen hook-konfiguration vald',
  'To modify or remove this hook, edit settings.json directly or ask Qwen to help.':
    'Om du vill ändra eller ta bort den här hooken kan du redigera settings.json direkt eller be Qwen om hjälp.',
  'Safe mode is on, so no hooks run in this session.':
    'Säkert läge är aktiverat, så inga hooks körs i den här sessionen.',
  'Bare mode is on, so no hooks run in this session.':
    'Minimalt läge är aktiverat, så inga hooks körs i den här sessionen.',
  'All hooks are disabled by the disableAllHooks setting.':
    'Alla hooks är inaktiverade av inställningen disableAllHooks.',
  'Timeout:': 'Tidsgräns:',
  'Status message:': 'Statusmeddelande:',
  'Condition:': 'Villkor:',
  'Options:': 'Alternativ:',
  'Skill:': 'Färdighet:',
  'runs in background': 'körs i bakgrunden',
  'runs once': 'körs en gång',
  sequential: 'sekventiell',
  // Hooks - Disabled Step
  'Hook Configuration - Disabled': 'Hook-konfiguration – inaktiverad',
  'All hooks are currently disabled. You have {{count}} that are not running.':
    'Alla hooks är inaktiverade just nu. Du har {{count}} som inte körs.',
  '{{count}} configured hook': '{{count}} konfigurerad hook',
  '{{count}} configured hooks': '{{count}} konfigurerade hooks',
  'When hooks are disabled:': 'När hooks är inaktiverade:',
  'No hook commands will execute': 'Inga hook-kommandon kommer att köras',
  'StatusLine will not be displayed': 'Statusraden kommer inte att visas',
  'Tool operations will proceed without hook validation':
    'Verktygsåtgärder fortsätter utan hook-validering',
  'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.':
    'Om du vill aktivera hooks igen tar du bort "disableAllHooks" från settings.json eller ber Qwen Code om hjälp.',
  // Hooks - Source
  Project: 'Projekt',
  User: 'Användare',
  Skill: 'Färdighet',
  System: 'System',
  Extension: 'Tillägg',
  'Local Settings': 'Lokala inställningar',
  'User Settings': 'Användarinställningar',
  'System Settings': 'Systeminställningar',
  Extensions: 'Tillägg',
  'Session (temporary)': 'Session (tillfällig)',
  // Hooks - Event Descriptions (short)
  'Before tool execution': 'Före verktygskörning',
  'After tool execution': 'Efter verktygskörning',
  'After tool execution fails': 'När verktygskörning misslyckas',
  'When notifications are sent': 'När aviseringar skickas',
  'When the user submits a prompt': 'När användaren skickar en prompt',
  'When a slash command expands into a prompt':
    'När ett snedstreckskommando expanderas till en prompt',
  'When a new session is started': 'När en ny session startas',
  'Right before Qwen Code concludes its response':
    'Strax innan Qwen Code avslutar sitt svar',
  'When a subagent (Agent tool call) is started':
    'När en underagent (Agent-verktygsanrop) startas',
  'Right before a subagent concludes its response':
    'Strax innan en underagent avslutar sitt svar',
  'Before conversation compaction': 'Före konversationskomprimering',
  'When a session is ending': 'När en session avslutas',
  'When a permission dialog is displayed': 'När en behörighetsdialog visas',
  'When a new todo item is created': 'När en ny att göra-post skapas',
  'When a todo item is marked as completed':
    'När en att göra-post markeras som slutförd',
  // Hooks - Event Descriptions (detailed)
  'Input to command is JSON of tool call arguments.':
    'Indata till kommandot är JSON med argument för verktygsanropet.',
  'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).':
    'Indata till kommandot är JSON med fälten "inputs" (argument för verktygsanrop) och "response" (svar från verktygsanrop).',
  'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.':
    'Indata till kommandot är JSON med tool_name, tool_input, tool_use_id, error, error_type, is_interrupt och is_timeout.',
  'Input to command is JSON with notification message and type.':
    'Indata till kommandot är JSON med aviseringsmeddelande och typ.',
  'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).':
    'Indata till kommandot är JSON med "prompt" (den aktuella modellbundna prompten) och valfritt "submitted_prompt" (textprojektionen som fångats vid en stödd inskickningsgräns).',
  'Input to command is JSON with command_name, command_args, and expanded prompt text.':
    'Indata till kommandot är JSON med command_name, command_args och expanderad prompttext.',
  'Input to command is JSON with session start source.':
    'Indata till kommandot är JSON med källa för sessionsstart.',
  'Input to command is JSON with session end reason.':
    'Indata till kommandot är JSON med orsak till sessionsslut.',
  'Input to command is JSON with agent_id and agent_type.':
    'Indata till kommandot är JSON med agent_id och agent_type.',
  'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.':
    'Indata till kommandot är JSON med agent_id, agent_type och agent_transcript_path.',
  'Input to command is JSON with compaction details.':
    'Indata till kommandot är JSON med detaljer om komprimeringen.',
  'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.':
    'Indata till kommandot är JSON med tool_name, tool_input och tool_use_id. Returnera JSON med hookSpecificOutput som innehåller beslutet att tillåta eller neka.',
  'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'Indata till kommandot är JSON med todo_id, todo_content, todo_status, all_todos och phase. Vid validering returneras JSON med decision (allow/block/deny) och reason. I postWrite ignoreras block/deny.',
  'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'Indata till kommandot är JSON med todo_id, todo_content, previous_status, all_todos och phase. Vid validering returneras JSON med decision (allow/block/deny) och reason. I postWrite ignoreras block/deny.',
  // Hooks - Exit Code Descriptions
  'stdout/stderr not shown': 'stdout/stderr visas inte',
  'show stderr to model and continue conversation':
    'visa stderr för modellen och fortsätt konversationen',
  'show stderr to user only': 'visa stderr endast för användaren',
  'stdout shown in transcript mode (ctrl+o)':
    'stdout visas i transkriptionsläge (Ctrl+O)',
  'show stderr to model immediately': 'visa stderr för modellen omedelbart',
  'show stderr to user only but continue with tool call':
    'visa stderr endast för användaren men fortsätt med verktygsanropet',
  'block processing, erase original prompt, and show stderr to user only':
    'blockera bearbetning, radera ursprunglig prompt och visa stderr endast för användaren',
  'block expanded prompt submission and show stderr to user only':
    'blockera inskickning av expanderad prompt och visa stderr endast för användaren',
  'stdout shown to Qwen': 'stdout visas för Qwen',
  'show stderr to user only (blocking errors ignored)':
    'visa stderr endast för användaren (blockerande fel ignoreras)',
  'command completes successfully': 'kommandot slutfördes',
  'stdout shown to subagent': 'stdout visas för underagenten',
  'show stderr to subagent and continue having it run':
    'visa stderr för underagenten och låt den fortsätta köra',
  'stdout appended as custom compact instructions':
    'stdout läggs till som anpassade komprimeringsinstruktioner',
  'block compaction': 'blockera komprimering',
  'show stderr to user only but continue with compaction':
    'visa stderr endast för användaren men fortsätt med komprimeringen',
  'use hook decision if provided': 'använd hook-beslut om det anges',
  'allow todo creation': 'tillåt skapande av att göra-post',
  'block todo creation and show reason to model':
    'blockera skapande av att göra-post och visa orsak för modellen',
  'allow todo completion': 'tillåt slutförande av att göra-post',
  'block todo completion and show reason to model':
    'blockera slutförande av att göra-post och visa orsak för modellen',
  // Hooks - Messages
  'Config not loaded.': 'Konfigurationen har inte lästs in.',
  'Hooks are not enabled. Enable hooks in settings to use this feature.':
    'Hooks är inte aktiverade. Aktivera hooks i inställningarna för att använda den här funktionen.',
  // ============================================================================
  // Commands - Session Export
  // ============================================================================
  'Export current session message history to a file':
    'Exportera meddelandehistoriken för aktuell session till en fil',
  'Export session to HTML format': 'Exportera sessionen till HTML-format',
  'Export session to JSON format': 'Exportera sessionen till JSON-format',
  'Export session to JSONL format (one message per line)':
    'Exportera sessionen till JSONL-format (ett meddelande per rad)',
  'Export session to markdown format':
    'Exportera sessionen till Markdown-format',

  // ============================================================================
  // Commands - Insights
  // ============================================================================
  'generate personalized programming insights from your chat history':
    'generera personliga programmeringsinsikter från din chatthistorik',

  // ============================================================================
  // Commands - Session History
  // ============================================================================
  'Resume a previous session': 'Återuppta en tidigare session',
  'Fork the current conversation into a new session':
    'Förgrena den aktuella konversationen till en ny session',
  'Spawn a background agent that inherits the full conversation':
    'Starta en bakgrundsagent som ärver hela konversationen',
  'Please provide a directive. Usage: /fork <directive>':
    'Ange ett direktiv. Användning: /fork <directive>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'Det går inte att förgrena medan ett svar eller verktygsanrop pågår. Vänta tills det är klart eller hantera det väntande verktygsanropet.',
  'Cannot fork before the first conversation turn.':
    'Det går inte att förgrena före den första konversationsomgången.',
  'The agent tool is unavailable; cannot fork.':
    'Agentverktyget är otillgängligt; kan inte förgrena.',
  'Failed to launch fork: {{error}}': 'Kunde inte starta förgrening: {{error}}',
  'the background agent could not be started.':
    'bakgrundsagenten kunde inte startas.',
  'User launched a background fork via /fork: {{directive}}':
    'Användaren startade en bakgrundsförgrening via /fork: {{directive}}',
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.':
    'Förgrenades till en bakgrundsagent. Den ärver konversationen och körs utan att blockera — följ den i panelen för bakgrundsuppgifter; den rapporterar tillbaka när den är klar.',
  'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'Det går inte att skapa en gren medan ett svar eller verktygsanrop pågår. Vänta tills det är klart eller hantera det väntande verktygsanropet.',
  'No conversation to branch.': 'Det finns ingen konversation att förgrena.',
  'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested':
    'Återställ ett verktygsanrop. Detta återställer konversationen och filhistoriken till det tillstånd de hade när verktygsanropet föreslogs',
  'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.':
    'Kunde inte identifiera terminaltypen. Terminaler som stöds: VS Code, Cursor, Windsurf och Trae.',
  'Terminal "{{terminal}}" is not supported yet.':
    'Terminalen "{{terminal}}" stöds inte ännu.',

  // === History collapse/expand commands ===
  'Set history to collapse by default when resuming a session':
    'Ställ in historik att vara hopfälld som standard när en session återupptas',
  'Set history to expand by default when resuming a session':
    'Ställ in historik att vara utfälld som standard när en session återupptas',
  'Expand the currently collapsed history transcript':
    'Fäll ut den för närvarande hopfällda historiktranskriptionen',
  'Control history display preferences and visibility':
    'Styr visningsinställningar och synlighet för historik',
  'History will be collapsed by default for future resumed sessions.':
    'Historik kommer att vara hopfälld som standard för framtida återupptagna sessioner.',
  'History will be expanded by default for future resumed sessions.':
    'Historik kommer att vara utfälld som standard för framtida återupptagna sessioner.',
  'History is already expanded in this session.':
    'Historiken är redan utfälld i den här sessionen.',
  'Usage: /history collapse-on-resume|expand-on-resume|expand-now':
    'Användning: /history collapse-on-resume|expand-on-resume|expand-now',
  'History collapsed: {{n}} messages hidden. Use /history expand-now to show.':
    'Historiken är hopfälld (dolda meddelanden: {{n}}). Använd /history expand-now för att visa.',

  // ============================================================================
  // Commands - Language
  // ============================================================================
  'Invalid language. Available: {{options}}':
    'Ogiltigt språk. Tillgängliga: {{options}}',
  'Language subcommands do not accept additional arguments.':
    'Underkommandon för språk tar inte emot ytterligare argument.',
  'Current UI language: {{lang}}': 'Aktuellt gränssnittsspråk: {{lang}}',
  'Current LLM output language: {{lang}}':
    'Aktuellt utdataspråk för LLM: {{lang}}',
  'Set UI language': 'Ange gränssnittsspråk',
  'Set LLM output language': 'Ange utdataspråk för LLM',
  'Usage: /language ui [{{options}}]': 'Användning: /language ui [{{options}}]',
  'Usage: /language output <language>':
    'Användning: /language output <language>',
  'Example: /language output 中文': 'Exempel: /language output 中文',
  'Example: /language output English': 'Exempel: /language output English',
  'Example: /language output 日本語': 'Exempel: /language output 日本語',
  'UI language changed to {{lang}}':
    'Gränssnittsspråket ändrades till {{lang}}',
  'LLM output language set to {{lang}}':
    'Utdataspråket för LLM har angetts till {{lang}}',
  'Please restart the application for the changes to take effect.':
    'Starta om programmet för att ändringarna ska träda i kraft.',
  'Failed to generate LLM output language rule file: {{error}}':
    'Kunde inte skapa regelfilen för LLM-utdataspråk: {{error}}',
  'Invalid command. Available subcommands:':
    'Ogiltigt kommando. Tillgängliga underkommandon:',
  'Available subcommands:': 'Tillgängliga underkommandon:',
  'To request additional UI language packs, please open an issue on GitHub.':
    'Öppna ett ärende på GitHub om du vill begära fler språkpaket för gränssnittet.',
  'Available options:': 'Tillgängliga alternativ:',
  'Set UI language to {{name}}': 'Ändra gränssnittsspråk till {{name}}',

  // ============================================================================
  // Commands - Approval Mode
  // ============================================================================
  'Tool Approval Mode': 'Godkännandeläge för verktyg',
  'Analyze only, do not modify files or execute commands':
    'Analysera endast, ändra inte filer och kör inga kommandon',
  'Require approval for file edits or shell commands':
    'Kräv godkännande för filredigeringar eller shell-kommandon',
  'Automatically approve file edits': 'Godkänn filredigeringar automatiskt',
  'Use classifier to automatically approve safe tool calls':
    'Använd klassificerare för att godkänna säkra verktygsanrop automatiskt',
  'Automatically approve all tools': 'Godkänn alla verktyg automatiskt',
  'Workspace approval mode exists and takes priority. User-level change will have no effect.':
    'Ett godkännandeläge för arbetsytan finns och har företräde. Ändringar på användarnivå får ingen effekt.',
  'Apply To': 'Tillämpa på',
  'Workspace Settings': 'Inställningar för arbetsyta',
  'Open auto-memory folder': 'Öppna mappen för autominne',
  'Auto-memory: {{status}}': 'Autominne: {{status}}',
  'Auto-dream: {{status}} · {{lastDream}} · /dream to run':
    'Auto-dream: {{status}} · {{lastDream}} · kör /dream',
  'Auto-skill: {{status}}': 'Autofärdighet: {{status}}',
  never: 'aldrig',
  on: 'på',
  off: 'av',
  'Remove matching entries from managed auto-memory.':
    'Ta bort matchande poster från hanterat autominne.',
  'Usage: /forget <memory text to remove>':
    'Användning: /forget <memory text to remove>',
  'No managed auto-memory entries matched: {{query}}':
    'Inga poster i hanterat autominne matchade: {{query}}',
  'Bind a GitHub pull request to this session':
    'Bind en pull request på GitHub till den här sessionen',
  'Usage: /pr [number | url | ~number | unbind <number | url>]':
    'Användning: /pr [number | url | ~number | unbind <number | url>]',
  'No PRs bound to this session.':
    'Inga PR:er är bundna till den här sessionen.',
  'Bound PRs: {{list}}': 'Bundna PR:er: {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url>]':
    'Ogiltig PR-referens. Användning: /pr [number | url | ~number | unbind <number | url>]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.':
    'Kunde inte hitta PR #{{number}} via gh. Ange den fullständiga PR-URL:en i stället.',
  'Bound PR #{{number}} to this session: {{url}}':
    'Band PR #{{number}} till den här sessionen: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}':
    'PR #{{number}} är redan bunden till den här sessionen: {{url}}',
  'Failed to bind PR #{{number}}.': 'Kunde inte binda PR #{{number}}.',
  'Failed to bind PR #{{number}}: {{message}}':
    'Kunde inte binda PR #{{number}}: {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}':
    'Tog bort bindningen av PR #{{number}} från den här sessionen: {{url}}',
  'PR #{{number}} is not bound to this session.':
    'PR #{{number}} är inte bunden till den här sessionen.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}':
    'PR #{{number}} är bunden till en annan URL i den här sessionen: {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}':
    'Kunde inte ta bort bindningen av PR #{{number}}: {{message}}',
  'Could not read the PR bindings for this session.':
    'Kunde inte läsa PR-bindningarna för den här sessionen.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.':
    'GitHub CLI (gh) är otillgängligt eller överskred tidsgränsen. Ange den fullständiga PR-URL:en för att binda utan det.',
  'Consolidate managed auto-memory topic files.':
    'Konsolidera ämnesfiler i hanterat autominne.',
  'Import MCP servers from Claude configs':
    'Importera MCP-servrar från Claude-konfigurationer',
  'Open MCP management dialog': 'Öppna hanteringsdialog för MCP',
  'Could not retrieve tool registry.': 'Kunde inte hämta verktygsregistret.',
  "Successfully authenticated and refreshed tools for '{{name}}'.":
    "Autentiserade och uppdaterade verktyg för '{{name}}'.",
  "Re-discovering tools from '{{name}}'...":
    "Söker efter verktyg på nytt från '{{name}}'...",
  "Discovered {{count}} tool(s) from '{{name}}'.":
    "Hittade {{count}} verktyg från '{{name}}'.",
  'Authentication complete. Returning to server details...':
    'Autentiseringen är klar. Återgår till serverdetaljer...',
  'Authentication successful.': 'Autentiseringen lyckades.',
  // ============================================================================
  // MCP Management Dialog
  // ============================================================================
  'Manage MCP servers': 'Hantera MCP-servrar',
  'Server Detail': 'Serverdetaljer',
  Tools: 'Verktyg',
  'Tool Detail': 'Verktygsdetaljer',
  'Loading...': 'Läser in...',
  'Unknown step': 'Okänt steg',
  'Esc to back': 'Esc tillbaka',
  '↑↓ to navigate · Enter to select · Esc to close':
    '↑↓ navigera · Enter välj · Esc stäng',
  '↑↓ to navigate · Enter to select · Esc to back':
    '↑↓ navigera · Enter välj · Esc tillbaka',
  '↑↓ to navigate · Enter to confirm · Esc to back':
    '↑↓ navigera · Enter bekräfta · Esc tillbaka',
  'User Settings (global)': 'Användarinställningar (globalt)',
  'Workspace Settings (project-specific)':
    'Arbetsyteinställningar (projektspecifikt)',
  'Disable server:': 'Inaktivera server:',
  'Select where to add the server to the exclude list:':
    'Välj var servern ska läggas till i undantagslistan:',
  'Press Enter to confirm, Esc to cancel':
    'Tryck på Enter för att bekräfta, Esc för att avbryta',
  'View tools': 'Visa verktyg',
  'View resources': 'Visa resurser',
  Reconnect: 'Återanslut',
  Enable: 'Aktivera',
  Disable: 'Inaktivera',
  Authenticate: 'Autentisera',
  'Re-authenticate': 'Autentisera igen',
  'Clear Authentication': 'Rensa autentisering',
  'Server:': 'Server:',
  'Command:': 'Kommando:',
  'Working Directory:': 'Arbetskatalog:',
  'No server selected': 'Ingen server vald',
  prompts: 'prompter',
  'Error:': 'Fel:',
  tool: 'verktyg',
  tools: 'verktyg',
  resource: 'resurs',
  resources: 'resurser',
  connected: 'ansluten',
  connecting: 'ansluter',
  disconnected: 'frånkopplad',
  'needs authentication': 'kräver autentisering',

  // MCP Server List
  'User MCPs': 'Användarens MCP-servrar',
  'Project MCPs': 'Projektets MCP-servrar',
  'Extension MCPs': 'Tilläggens MCP-servrar',
  server: 'server',
  servers: 'servrar',
  'Add MCP servers to your settings to get started.':
    'Lägg till MCP-servrar i dina inställningar för att komma igång.',
  'Run qwen --debug to see error logs': 'Kör qwen --debug för att se felloggar',

  // MCP OAuth Authentication
  'OAuth Authentication': 'OAuth-autentisering',
  'Authenticating... Please complete the login in your browser.':
    'Autentiserar... Slutför inloggningen i din webbläsare.',
  'Press c to copy the authorization URL to your clipboard.':
    'Tryck på c för att kopiera auktoriserings-URL:en till urklipp.',
  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.':
    'Kopieringsbegäran skickades till din terminal. Om inklistringen är tom kopierar du URL:en ovan manuellt.',
  'Cannot write to terminal — copy the URL above manually.':
    'Kan inte skriva till terminalen — kopiera URL:en ovan manuellt.',
  // MCP Tool List
  'No tools available for this server.':
    'Inga verktyg är tillgängliga för den här servern.',
  destructive: 'destruktivt',
  'read-only': 'skrivskyddat',
  'open-world': 'öppen värld',
  idempotent: 'idempotent',
  'Tools for {{serverName}}': 'Verktyg för {{serverName}}',
  '{{current}}/{{total}}': '{{current}}/{{total}}',

  // MCP Tool Detail
  required: 'obligatoriskt',
  Parameters: 'Parametrar',
  'No tool selected': 'Inget verktyg valt',
  Server: 'Server',

  // MCP Resource List/Detail
  'No resources available for this server.':
    'Inga resurser är tillgängliga för den här servern.',
  'Resources for {{serverName}}': 'Resurser för {{serverName}}',
  'No resource selected': 'Ingen resurs vald',
  'Resource Detail': 'Resursdetaljer',
  'URI:': 'URI:',
  'MIME Type:': 'MIME-typ:',
  'Size:': 'Storlek:',
  '{{count}} bytes': '{{count}} byte',
  'Reference in chat': 'Referera i chatten',
  'MCP server': 'MCP-server',
  'MCP resource server': 'MCP-resursserver',

  // Invalid tool related translations
  '{{count}} invalid tools': 'Ogiltiga verktyg: {{count}}',
  invalid: 'ogiltig',
  'invalid: {{reason}}': 'ogiltig: {{reason}}',
  'missing name': 'namn saknas',
  'missing description': 'beskrivning saknas',
  '(unnamed)': '(namnlös)',
  'Warning: This tool cannot be called by the LLM':
    'Varning: Det här verktyget kan inte anropas av LLM:en',
  Reason: 'Orsak',
  'Tools must have both name and description to be used by the LLM.':
    'Verktyg måste ha både namn och beskrivning för att kunna användas av LLM:en.',
  // ===========================================================
  // Commands - Summary
  // ============================================================================
  'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md':
    'Skapa en projektsammanfattning och spara den i .qwen/PROJECT_SUMMARY.md',
  'No chat client available to generate summary.':
    'Ingen chattklient tillgänglig för att skapa sammanfattning.',
  'Already generating summary, wait for previous request to complete':
    'En sammanfattning genereras redan, vänta tills föregående begäran är klar',
  'No conversation found to summarize.':
    'Ingen konversation hittades att sammanfatta.',
  'Summary path already exists and is not a generated summary: {{path}}':
    'Sammanfattningssökvägen finns redan och är inte en genererad sammanfattning: {{path}}',
  'Summary path must be within the project root.':
    'Sammanfattningssökvägen måste ligga inom projektroten.',
  'Summary path resolves to an existing directory: {{path}}':
    'Sammanfattningssökvägen pekar på en befintlig katalog: {{path}}',
  'Summary path ends with a separator but is an existing file: {{path}}':
    'Sammanfattningssökvägen slutar med en avgränsare men är en befintlig fil: {{path}}',
  'Failed to generate project context summary: {{error}}':
    'Kunde inte skapa sammanfattning av projektkontexten: {{error}}',
  'Saved project summary to {{filePathForDisplay}}.':
    'Sparade projektsammanfattningen i {{filePathForDisplay}}.',
  'Saving project summary...': 'Sparar projektsammanfattning...',
  'Generating project summary...': 'Genererar projektsammanfattning...',
  'Processing summary...': 'Bearbetar sammanfattning...',
  'Project summary generated and saved successfully!':
    'Projektsammanfattningen skapades och sparades!',
  'Saved to: {{filePath}}': 'Sparad i: {{filePath}}',
  'Failed to generate summary - no text content received from LLM response':
    'Kunde inte skapa sammanfattning — inget textinnehåll mottogs från LLM-svaret',

  // ============================================================================
  // Commands - Model
  // ============================================================================
  'Switch the model for this session (--fast for suggestion model, [model-id] to switch immediately).':
    'Byt modell för den här sessionen (--fast för förslagsmodell, [model-id] för att byta direkt).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, [model-id] to switch immediately).':
    'Byt modell för den här sessionen (--fast för förslagsmodell, --voice för rösttranskriberingsmodell, [model-id] för att byta direkt).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Byt modell för den här sessionen (--fast för förslagsmodell, --voice för rösttranskriberingsmodell, --vision för bildbryggemodell, --project för att spara i projektinställningar, --global för att spara i användarinställningar, [model-id] för att byta direkt, eller [model-id] [prompt] för att köra en engångsprompt på en annan modell; prompten skickas ordagrant utan expansion av @fil).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Byt modell för den här sessionen (--fast för förslagsmodell, --voice för rösttranskriberingsmodell, --vision för bildbryggemodell, --compaction för chattkomprimeringsmodell, --image för bildgenereringsmodell, --project för att spara i projektinställningar, --global för att spara i användarinställningar, [model-id] för att byta direkt, eller [model-id] [prompt] för att köra en engångsprompt på en annan modell; prompten skickas ordagrant utan expansion av @fil).',
  "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.":
    "Engångsåsidosättning direkt i prompten stöds inte i det här läget — kör '/model {{model}}' först och skicka sedan din prompt.",
  "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.":
    "Engångsåsidosättning direkt i prompten kan inte byta leverantör. '{{model}}' tillhör en annan leverantör — kör '/model {{model}}' först och skicka sedan din prompt.",
  "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.":
    "⚠ '{{model}}' är inte en känd bildkapabel modell; bildbryggan kan misslyckas med bilder.",
  'Set a lighter model for prompt suggestions and speculative execution':
    'Välj en lättare modell för promptförslag och spekulativ körning',
  'Toggle voice dictation input': 'Slå på eller av röstdiktering',
  'Set the model for voice transcription': 'Välj modell för rösttranskribering',
  'Set the image-capable model used to transcribe images for a text-only main model':
    'Välj bildkapabel modell som tolkar bilder åt en ren textbaserad huvudmodell',
  'Set the model used to generate images': 'Välj modell för bildgenerering',
  'Set the model used for chat compression (auto-compaction)':
    'Välj modell för chattkomprimering (autokomprimering)',
  'Persist the model selection to the project settings (workspace scope)':
    'Spara modellvalet i projektinställningarna (arbetsyteomfång)',
  'Persist the model selection to the user settings (global scope)':
    'Spara modellvalet i användarinställningarna (globalt omfång)',
  'Select Fast Model': 'Välj snabbmodell',
  'Select Vision Model': 'Välj bildmodell',
  'Select Image Model': 'Välj bildgenereringsmodell',
  'Select Compaction Model': 'Välj komprimeringsmodell',
  'Select Voice Model': 'Välj röstmodell',
  'Vision Model': 'Bildmodell',
  'Image Model': 'Bildgenereringsmodell',
  'Compaction Model': 'Komprimeringsmodell',
  'Compaction model override cleared':
    'Åsidosättning av komprimeringsmodell rensades',
  'Current compaction model: {{compactionModel}}\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.':
    'Aktuell komprimeringsmodell: {{compactionModel}}\nAnvänd "/model --compaction <model-id>" för att ange komprimeringsmodell, eller "/model --compaction clear" för att rensa åsidosättningen.',
  'not set (falls back to the main model)':
    'ej angiven (faller tillbaka på huvudmodellen)',
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --compaction without a model to choose from configured models.':
    'Konfigurera modeller i settings.modelProviders och kontrollera att nödvändiga miljövariabler är angivna. I interaktivt läge kör du /auth för att konfigurera eller byta leverantör, eller kör /model --compaction utan modell för att välja bland konfigurerade modeller.',
  'Voice Model': 'Röstmodell',
  'No voice detected. Please start speaking':
    'Ingen röst upptäcktes. Börja tala',
  'Selected compaction model is unavailable.':
    'Den valda komprimeringsmodellen är otillgänglig.',
  'Selected voice model is unavailable.':
    'Den valda röstmodellen är otillgänglig.',
  'Selected image model is unavailable.':
    'Den valda bildgenereringsmodellen är otillgänglig.',
  "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.":
    "Röstmodellen '{{model}}' är konfigurerad mer än en gång. Ta bort duplicerade modell-ID:n innan du väljer den för rösttranskribering.",
  'Voice dictation: {{status}} (mode: {{mode}}, {{modelText}}).':
    'Röstdiktering: {{status}} (läge: {{mode}}, {{modelText}}).',
  'model: {{voiceModel}}': 'modell: {{voiceModel}}',
  'no voice model selected': 'ingen röstmodell vald',
  'Voice dictation disabled.': 'Röstdiktering inaktiverad.',
  'Usage: /voice [hold|tap|off|status]':
    'Användning: /voice [hold|tap|off|status]',
  'No voice model selected. Run /model --voice to choose one before enabling voice dictation.':
    'Ingen röstmodell vald. Kör /model --voice för att välja en innan du aktiverar röstdiktering.',
  'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using {{voiceModel}}.':
    'Röstdiktering aktiverad (tryckläge). Tryck på Mellanslag vid en tom prompt för att börja, tryck igen eller gör en paus för att stoppa och skicka med {{voiceModel}}.',
  'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with {{voiceModel}}.':
    'Röstdiktering aktiverad (håll-in-läge). Håll ner Mellanslag vid en tom prompt för att diktera med {{voiceModel}}.',
  'No models are configured.': 'Inga modeller är konfigurerade.',
  'Configured models: {{models}}.': 'Konfigurerade modeller: {{models}}.',
  'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.':
    'Konfigurera ett unikt modell-ID i settings.modelProviders eller kör /model --voice för att välja en tillgänglig modell.',
  "Voice model '{{modelName}}' is not configured.":
    "Röstmodellen '{{modelName}}' är inte konfigurerad.",
  "Voice model '{{modelName}}' cannot be used for transcription.":
    "Röstmodellen '{{modelName}}' kan inte användas för transkribering.",
  "Voice model '{{modelName}}' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.":
    "Röstmodellen '{{modelName}}' kan inte användas för transkribering. Konfigurera en OpenAI-kompatibel modell med baseUrl i settings.modelProviders.",
  'Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.':
    'Konfigurera en OpenAI-kompatibel modell med baseUrl i settings.modelProviders.',
  'Microphone access is denied. Enable it for your terminal in System Settings → Privacy & Security → Microphone, then restart voice dictation.':
    'Åtkomst till mikrofonen nekades. Aktivera den för din terminal i Systeminställningar → Integritet och säkerhet → Mikrofon och starta sedan om röstdikteringen.',
  'Voice dictation is not supported on {{platform}}.':
    'Röstdiktering stöds inte på {{platform}}.',
  'Voice dictation needs microphone access, which is unavailable in this WSL session. Use WSLg/PulseAudio, or run Qwen Code on a host with a microphone.':
    'Röstdiktering kräver mikrofonåtkomst, vilket inte är tillgängligt i den här WSL-sessionen. Använd WSLg/PulseAudio eller kör Qwen Code på en värd med mikrofon.',
  'Voice dictation needs microphone access. macOS will ask the first time you record — approve it, then start again. Your first recording may be empty while the dialog is open.':
    'Röstdiktering kräver mikrofonåtkomst. macOS frågar första gången du spelar in — godkänn och börja sedan om. Den första inspelningen kan vara tom medan dialogrutan är öppen.',
  'Voice: recording': 'Röst: spelar in',
  'Voice: transcribing': 'Röst: transkriberar',
  'Voice: refining': 'Röst: förfinar',
  'listening…': 'lyssnar…',
  'transcribing…': 'transkriberar…',
  'refining…': 'förfinar…',
  'Content generator configuration not available.':
    'Konfiguration för innehållsgenerator är inte tillgänglig.',
  'Authentication type not available.':
    'Autentiseringstyp är inte tillgänglig.',
  'No models available for the current authentication type ({{authType}}).':
    'Inga modeller är tillgängliga för aktuell autentiseringstyp ({{authType}}).',
  // Needs translation
  ' (not in model registry)': ' (inte i modellregistret)',

  // ============================================================================
  // Commands - Clear
  // ============================================================================
  'Starting a new session, resetting chat, and clearing terminal.':
    'Startar en ny session, återställer chatten och rensar terminalen.',
  'Starting a new session and clearing.': 'Startar en ny session och rensar.',

  // ============================================================================
  // Commands - Compress
  // ============================================================================
  'Already compressing, wait for previous request to complete':
    'Komprimering pågår redan, vänta tills föregående begäran är klar',
  'Failed to compress chat history.': 'Kunde inte komprimera chatthistoriken.',
  'Failed to compress chat history: {{error}}':
    'Kunde inte komprimera chatthistoriken: {{error}}',
  'Compressing chat history': 'Komprimerar chatthistorik',
  'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.':
    'Chatthistoriken komprimerades från {{originalTokens}} till {{newTokens}} tokens.',
  'Compression was not beneficial for this history size.':
    'Komprimering gav ingen nytta för den här historikstorleken.',
  'Chat history compression did not reduce size. This may indicate issues with the compression prompt.':
    'Komprimering av chatthistoriken minskade inte storleken. Det kan tyda på problem med komprimeringsprompten.',
  'Could not compress chat history due to a token counting error.':
    'Kunde inte komprimera chatthistoriken på grund av ett tokenräkningsfel.',
  'Could not compress chat history because the compression summary was empty.':
    'Kunde inte komprimera chatthistoriken eftersom komprimeringssammanfattningen var tom.',
  'Could not compress chat history because the compression summary was truncated.':
    'Kunde inte komprimera chatthistoriken eftersom komprimeringssammanfattningen trunkerades.',
  'Could not compress chat history due to an API error.':
    'Kunde inte komprimera chatthistoriken på grund av ett API-fel.',
  'Could not compress chat history due to an API error: {{detail}}.':
    'Kunde inte komprimera chatthistoriken på grund av ett API-fel: {{detail}}.',
  'Could not compress chat history because it is too large for the context window.':
    'Kunde inte komprimera chatthistoriken eftersom den är för stor för kontextfönstret.',
  // ============================================================================
  // Commands - Directory
  // ============================================================================
  'Configuration is not available.': 'Konfigurationen är inte tillgänglig.',
  'Please provide at least one path to add.':
    'Ange minst en sökväg att lägga till.',
  'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.':
    'Kommandot /directory add stöds inte i restriktiva sandlådeprofiler. Använd --include-directories när du startar sessionen i stället.',
  "Error adding '{{path}}': {{error}}":
    "Fel vid tillägg av '{{path}}': {{error}}",
  'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}':
    'Lade till QWEN.md-filer från följande kataloger (om sådana finns):\n- {{directories}}',
  'Error refreshing memory: {{error}}':
    'Fel vid uppdatering av minne: {{error}}',
  'Successfully added directories:\n- {{directories}}':
    'Lade till kataloger:\n- {{directories}}',
  'Current workspace directories:\n{{directories}}':
    'Aktuella kataloger i arbetsytan:\n{{directories}}',

  // ============================================================================
  // Commands - Docs
  // ============================================================================
  'Please open the following URL in your browser to view the documentation:\n{{url}}':
    'Öppna följande URL i din webbläsare för att läsa dokumentationen:\n{{url}}',
  'Opening documentation in your browser: {{url}}':
    'Öppnar dokumentationen i din webbläsare: {{url}}',

  // ============================================================================
  // Dialogs - Tool Confirmation
  // ============================================================================
  'Do you want to proceed?': 'Vill du fortsätta?',
  'Yes, allow once': 'Ja, tillåt en gång',
  'Allow always': 'Tillåt alltid',
  Yes: 'Ja',
  No: 'Nej',
  'No (esc)': 'Nej (Esc)',
  'Modify in progress:': 'Ändring pågår:',
  'Save and close external editor to continue':
    'Spara och stäng den externa redigeraren för att fortsätta',
  'Apply this change?': 'Vill du verkställa den här ändringen?',
  'Yes, allow always': 'Ja, tillåt alltid',
  'Modify with external editor': 'Ändra i extern redigerare',
  'No, suggest changes (esc)': 'Nej, föreslå ändringar (Esc)',
  "Allow execution of: '{{command}}'?": "Tillåt körning av: '{{command}}'?",
  'Always allow in this project': 'Tillåt alltid i det här projektet',
  'Always allow {{action}} in this project':
    'Tillåt alltid {{action}} i det här projektet',
  'Always allow for this user': 'Tillåt alltid för den här användaren',
  'Always allow {{action}} for this user':
    'Tillåt alltid {{action}} för den här användaren',
  'Yes, restore previous mode ({{mode}})':
    'Ja, återställ föregående läge ({{mode}})',
  'Yes, and auto-accept edits': 'Ja, och godkänn redigeringar automatiskt',
  'Yes, and manually approve edits': 'Ja, och godkänn redigeringar manuellt',
  'No, keep planning (esc)': 'Nej, fortsätt planera (Esc)',
  'URLs to fetch:': 'URL:er att hämta:',
  'MCP Server: {{server}}': 'MCP-server: {{server}}',
  'Tool: {{tool}}': 'Verktyg: {{tool}}',
  'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?':
    'Tillåt körning av MCP-verktyget "{{tool}}" från servern "{{server}}"?',
  // ============================================================================
  // Dialogs - Shell Confirmation
  // ============================================================================
  'Shell Command Execution': 'Körning av shell-kommando',
  'A custom command wants to run the following shell commands:':
    'Ett eget kommando vill köra följande shell-kommandon:',
  // ============================================================================
  // Dialogs - Welcome Back
  // ============================================================================
  'Current Plan:': 'Aktuell plan:',
  'Progress: {{done}}/{{total}} tasks completed':
    'Framsteg: {{done}}/{{total}} slutfört',
  ', {{inProgress}} in progress': ', {{inProgress}} pågår',
  'Pending Tasks:': 'Väntande uppgifter:',
  'What would you like to do?': 'Vad vill du göra?',
  'Choose how to proceed with your session:':
    'Välj hur du vill fortsätta med din session:',
  'Start new chat session': 'Starta en ny chattsession',
  'Continue previous conversation': 'Fortsätt föregående konversation',
  'Welcome back! (Last updated: {{timeAgo}})':
    'Välkommen tillbaka! (Senast uppdaterad: {{timeAgo}})',
  'Overall Goal:': 'Övergripande mål:',
  'Connect a Provider': 'Anslut en leverantör',
  'You must connect a provider to proceed. Press Ctrl+C again to exit.':
    'Du måste ansluta en leverantör för att fortsätta. Tryck på Ctrl+C igen för att avsluta.',
  'Terms of Services and Privacy Notice':
    'Användarvillkor och integritetspolicy',
  'Qwen OAuth': 'Qwen OAuth',
  'Discontinued — switch to Coding Plan or API Key':
    'Avvecklad — byt till Coding Plan eller API-nyckel',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select Coding Plan or API Key instead.':
    'Gratisnivån för Qwen OAuth avvecklades 2026-04-15. Välj Coding Plan eller API-nyckel i stället.',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.':
    'Gratisnivån för Qwen OAuth avvecklades 2026-04-15. Välj en modell från en annan leverantör eller kör /auth för att byta.',
  '\n⚠ Qwen OAuth free tier was discontinued on 2026-04-15. Please select another option.\n':
    '\n⚠ Gratisnivån för Qwen OAuth avvecklades 2026-04-15. Välj ett annat alternativ.\n',
  'Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    'Betald · Upp till 6 000 förfrågningar/5 tim · Alla modeller i Alibaba Cloud Coding Plan',
  'For teams · Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    'För team · Betald · Upp till 6 000 förfrågningar/5 tim · Alla modeller i Alibaba Cloud Coding Plan',
  'For individual developers · Pay per model call · 5-hour/weekly quotas':
    'För enskilda utvecklare · Betala per modellanrop · 5-timmars-/veckokvoter',
  Subscribe: 'Prenumerera',
  'Paid subscription plans from Alibaba Cloud ModelStudio':
    'Betalda prenumerationsplaner från Alibaba Cloud ModelStudio',
  'Select Subscription Plan': 'Välj prenumerationsplan',
  'Alibaba Cloud Coding Plan': 'Alibaba Cloud Coding Plan',
  'Alibaba Cloud Token Plan': 'Alibaba Cloud Token Plan',
  'Pay-as-you-go tokens · Configure ModelStudio standard API key':
    'Betala per förbrukad token · Konfigurera standard-API-nyckel för ModelStudio',
  'For individuals · Pay-as-you-go tokens · Dedicated Token Plan endpoint':
    'För enskilda · Betala per förbrukad token · Dedikerad slutpunkt för Token Plan',
  'For teams/companies · Credits deducted by token usage · Dedicated API key and base URL':
    'För team och företag · Krediter dras efter tokenanvändning · Dedikerad API-nyckel och bas-URL',
  'Token Plan documentation': 'Dokumentation för Token Plan',
  'Bring your own API key': 'Använd din egen API-nyckel',
  'Browser-based authentication with third-party providers (e.g. OpenRouter, ModelScope)':
    'Webbläsarbaserad autentisering hos tredjepartsleverantörer (t.ex. OpenRouter, ModelScope)',
  'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.':
    'Autentiseringstypen är tvingad till {{enforcedType}}, men du använder för närvarande {{currentType}}.',
  'Qwen Subscription': 'Qwen-prenumeration',
  'Qwen Account with Subscription': 'Qwen-konto med prenumeration',
  'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai':
    'Lås upp Qwen Code + Agent med Plus- eller Pro-plan på chat.qwen.ai',
  'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.':
    'Öppnar chat.qwen.ai i din webbläsare… Logga in där för att ansluta Qwen Code.',
  "If the browser didn't open, visit:": 'Om webbläsaren inte öppnades, besök:',
  'Waiting for sign-in…': 'Väntar på inloggning…',
  'c to copy link · Esc to cancel': 'c kopiera länk · Esc avbryt',
  'Authentication timed out. Please try again or select a different authentication method.':
    'Tidsgränsen för autentisering överskreds. Försök igen eller välj en annan autentiseringsmetod.',
  'Signed in as {{email}}': 'Inloggad som {{email}}',
  'Signed in successfully · {{email}}': 'Inloggningen lyckades · {{email}}',
  'Current plan: Qwen {{plan}}. Qwen Code is ready.':
    'Aktuell plan: Qwen {{plan}}. Qwen Code är redo.',
  'Model: {{model}}. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.':
    'Modell: {{model}}. Kör /upgrade för att uppgradera din plan, /usage för att se förbrukning, /model för att byta modell eller /effort för att ändra resonemangsnivå.',
  'Common commands: /usage   /upgrade   /model   /effort   /status   /logout':
    'Vanliga kommandon: /usage   /upgrade   /model   /effort   /status   /logout',
  'Signed in as {{email}} (Qwen {{plan}})':
    'Inloggad som {{email}} (Qwen {{plan}})',
  'Qwen {{plan}} is active · usage is included with your plan':
    'Qwen {{plan}} är aktiv · användning ingår i din plan',
  'Model: {{model}}': 'Modell: {{model}}',
  'Qwen Code is included with Qwen Plus and Pro':
    'Qwen Code ingår i Qwen Plus och Pro',
  "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.":
    'Du är inloggad med ett {{plan}}-konto som inte inkluderar Qwen Code. Välj Plus eller Pro i din webbläsare; terminalen fortsätter automatiskt när du har börjat prenumerera.',
  'Waiting for your subscription to become active…':
    'Väntar på att din prenumeration ska aktiveras…',
  'Your Qwen session has expired. Run /auth to sign in again.':
    'Din Qwen-session har löpt ut. Kör /auth för att logga in igen.',
  'Your login credentials are no longer valid. Run /auth to sign in again.':
    'Dina inloggningsuppgifter är inte längre giltiga. Kör /auth för att logga in igen.',
  'Checking your subscription…': 'Kontrollerar din prenumeration…',
  'Retry Connection': 'Försök ansluta igen',
  'View Plans': 'Visa planer',
  'Opens the Qwen Code plans page in your browser':
    'Öppnar plansidan för Qwen Code i din webbläsare',
  'Switch Provider': 'Byt leverantör',
  'Use another account': 'Använd ett annat konto',
  'Choose another model provider': 'Välj en annan modellleverantör',
  'Sign out': 'Logga ut',
  'Enter to select, ↑↓ to navigate · Esc to close':
    'Enter välj, ↑↓ navigera · Esc stäng',
  'Qwen OAuth Authentication': 'Qwen OAuth-autentisering',
  'Please visit this URL to authorize:':
    'Besök den här URL:en för att auktorisera:',
  'Waiting for authorization': 'Väntar på auktorisering',
  'Time remaining:': 'Återstående tid:',
  'Qwen OAuth Authentication Timeout':
    'Tidsgräns för Qwen OAuth-autentisering överskreds',
  'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.':
    'OAuth-token har löpt ut (över {{seconds}} sekunder). Välj autentiseringsmetod igen.',
  'Press any key to return to authentication type selection.':
    'Tryck på valfri tangent för att återgå till val av autentiseringstyp.',
  'Waiting for Qwen OAuth authentication...':
    'Väntar på Qwen OAuth-autentisering...',
  'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.':
    'API-nyckel saknas för OpenAI-kompatibel autentisering. Ange settings.security.auth.apiKey eller sätt miljövariabeln {{envKeyHint}}.',
  '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.':
    'Miljövariabeln {{envKeyHint}} hittades inte. Ange den i din .env-fil eller i dina miljövariabler.',
  '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.':
    'Miljövariabeln {{envKeyHint}} hittades inte (eller ange settings.security.auth.apiKey). Ange den i din .env-fil eller i dina miljövariabler.',
  'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.':
    'API-nyckel saknas för OpenAI-kompatibel autentisering. Ange miljövariabeln {{envKeyHint}}.',
  'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.':
    'Leverantören Anthropic saknar obligatorisk baseUrl i modelProviders[].baseUrl.',
  'ANTHROPIC_BASE_URL environment variable not found.':
    'Miljövariabeln ANTHROPIC_BASE_URL hittades inte.',
  'Invalid auth method selected.': 'Ogiltig autentiseringsmetod vald.',
  'Failed to authenticate. Message: {{message}}':
    'Autentiseringen misslyckades. Meddelande: {{message}}',
  'Authenticated successfully with {{authType}} credentials.':
    'Autentiserade med inloggningsuppgifter för {{authType}}.',
  'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}':
    'Ogiltigt värde för QWEN_DEFAULT_AUTH_TYPE: "{{value}}". Giltiga värden är: {{validValues}}',
  // ============================================================================
  // Dialogs - Model
  // ============================================================================
  'Select Model': 'Välj modell',
  ' (this project)': ' (det här projektet)',
  ' (global)': ' (globalt)',
  'API Key': 'API-nyckel',
  '(default)': '(standard)',
  '(not set)': '(ej angiven)',
  Modality: 'Modalitet',
  'Context Window': 'Kontextfönster',
  text: 'text',
  'text-only': 'endast text',
  image: 'bild',
  pdf: 'PDF',
  audio: 'ljud',
  video: 'video',
  'not set': 'ej angiven',
  'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.':
    'Aktuell röstmodell: {{voiceModel}}\nAnvänd "/model --voice <model-id>" för att ange röstmodell.',
  'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.':
    'Aktuell bildmodell: {{visionModel}}\nAnvänd "/model --vision <model-id>" för att ange bildbryggemodell.',
  'Set the vision bridge timeout in seconds (use with --vision)':
    'Ange tidsgräns för bildbryggan i sekunder (används med --vision)',
  '--timeout can only be used with --vision.':
    '--timeout kan endast användas tillsammans med --vision.',
  'Invalid --timeout value "{{value}}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.':
    'Ogiltigt värde för --timeout: "{{value}}". Ange ett positivt heltal sekunder, till exempel 60, 60s eller 90000ms.',
  'Vision bridge timeout: {{timeout}}': 'Tidsgräns för bildbrygga: {{timeout}}',
  'Saved vision bridge timeout {{timeout}}{{scope}}. A higher-priority setting keeps the effective timeout at {{effectiveTimeout}}.':
    'Sparade tidsgräns för bildbrygga {{timeout}}{{scope}}. En inställning med högre prioritet behåller den effektiva tidsgränsen på {{effectiveTimeout}}.',
  'Vision bridge timeout: {{timeout}}\nUse "/model --vision --timeout <seconds>" to change it.':
    'Tidsgräns för bildbrygga: {{timeout}}\nAnvänd "/model --vision --timeout <seconds>" för att ändra den.',
  '{{timeout}} (default)': '{{timeout}} (standard)',
  'Current image model: {{imageModel}}\nUse "/model --image <model-id>" to set the image generation model.':
    'Aktuell bildgenereringsmodell: {{imageModel}}\nAnvänd "/model --image <model-id>" för att ange bildgenereringsmodell.',
  "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.":
    "Röstmodellen '{{modelName}}' är tvetydig. Konfigurera ett unikt modell-ID innan du använder /model --voice.",
  "Image model '{{modelName}}' matches multiple configured endpoints. Run /model --image without an argument and choose the exact endpoint.":
    "Bildgenereringsmodellen '{{modelName}}' matchar flera konfigurerade slutpunkter. Kör /model --image utan argument och välj exakt slutpunkt.",
  "Image model '{{modelName}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "Bildgenereringsmodellen '{{modelName}}' måste ange en giltig HTTPS-bas-URL och en miljövariabel för autentiseringsuppgifter.",
  "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "'{{model}}' måste ange en giltig HTTPS-bas-URL och en miljövariabel för autentiseringsuppgifter.",
  none: 'ingen',
  unknown: 'okänd',
  // ============================================================================
  // Dialogs - Permissions
  // ============================================================================
  'Manage folder trust settings': 'Hantera inställningar för mappförtroende',
  'Manage permission rules': 'Hantera behörighetsregler',
  Allow: 'Tillåt',
  Ask: 'Fråga',
  Deny: 'Neka',
  Workspace: 'Arbetsyta',
  "Qwen Code won't ask before using allowed tools.":
    'Qwen Code frågar inte innan tillåtna verktyg används.',
  'Qwen Code will ask before using these tools.':
    'Qwen Code frågar innan dessa verktyg används.',
  'Qwen Code is not allowed to use denied tools.':
    'Qwen Code får inte använda nekade verktyg.',
  'Manage trusted directories for this workspace.':
    'Hantera betrodda kataloger för den här arbetsytan.',
  'Any use of the {{tool}} tool': 'All användning av verktyget {{tool}}',
  "{{tool}} commands matching '{{pattern}}'":
    "{{tool}}-kommandon som matchar '{{pattern}}'",
  'From user settings': 'Från användarinställningar',
  'From project settings': 'Från projektinställningar',
  'From session': 'Från session',
  'Project settings': 'Projektinställningar',
  'Checked in at .qwen/settings.json': 'Incheckad i .qwen/settings.json',
  'User settings': 'Användarinställningar',
  'Saved in at ~/.qwen/settings.json': 'Sparad i ~/.qwen/settings.json',
  'Add a new rule…': 'Lägg till ny regel…',
  'Add {{type}} permission rule': 'Lägg till behörighetsregel ({{type}})',
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    'Behörighetsregler består av ett verktygsnamn, valfritt följt av en specificerare inom parentes.',
  'e.g.,': 't.ex.',
  or: 'eller',
  'Enter permission rule…': 'Ange behörighetsregel…',
  'Enter to submit · Esc to cancel': 'Enter skicka · Esc avbryt',
  'Where should this rule be saved?': 'Var ska den här regeln sparas?',
  'Enter to confirm · Esc to cancel': 'Enter bekräfta · Esc avbryt',
  'Delete {{type}} rule?': 'Ta bort regel ({{type}})?',
  'Are you sure you want to delete this permission rule?':
    'Vill du ta bort den här behörighetsregeln?',
  'Permissions:': 'Behörigheter:',
  '(←/→ or tab to cycle)': '(←/→ eller Tab för att växla)',
  'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel':
    '↑↓ navigera · Enter välj · skriv för att söka · Esc avbryt',
  'Search…': 'Sök…',
  // Workspace directory management
  'Add directory…': 'Lägg till katalog…',
  'Add directory to workspace': 'Lägg till katalog i arbetsytan',
  'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.':
    'Qwen Code kan läsa filer i arbetsytan och göra ändringar när automatiskt godkännande av redigeringar är aktiverat.',
  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    'Qwen Code kommer att kunna läsa filer i den här katalogen och göra ändringar när automatiskt godkännande av redigeringar är aktiverat.',
  'Enter the path to the directory:': 'Ange sökvägen till katalogen:',
  'Enter directory path…': 'Ange katalogsökväg…',
  'Tab to complete · Enter to add · Esc to cancel':
    'Tab komplettera · Enter lägg till · Esc avbryt',
  'Remove directory?': 'Ta bort katalog?',
  'Are you sure you want to remove this directory from the workspace?':
    'Vill du ta bort den här katalogen från arbetsytan?',
  '  (Original working directory)': '  (Ursprunglig arbetskatalog)',
  '  (from settings)': '  (från inställningar)',
  'Directory does not exist.': 'Katalogen finns inte.',
  'Path is not a directory.': 'Sökvägen är inte en katalog.',
  'This directory is already in the workspace.':
    'Den här katalogen finns redan i arbetsytan.',
  'Already covered by existing directory: {{dir}}':
    'Täcks redan av befintlig katalog: {{dir}}',

  // ============================================================================
  // Status Bar
  // ============================================================================
  'Using:': 'Använder:',
  '{{count}} open file': '{{count}} öppen fil',
  '{{count}} open files': '{{count}} öppna filer',
  '(ctrl+g to view)': '(Ctrl+G visa)',
  '{{count}} {{name}} file': '{{count}} {{name}}-fil',
  '{{count}} {{name}} files': '{{count}} {{name}}-filer',
  '{{count}} MCP server': '{{count}} MCP-server',
  '{{count}} MCP servers': '{{count}} MCP-servrar',
  '{{count}} Blocked': 'Blockerade: {{count}}',
  '(ctrl+t to view)': '(Ctrl+T visa)',
  '(ctrl+t to toggle)': '(Ctrl+T växla)',
  'Press Ctrl+C again to exit.': 'Tryck på Ctrl+C igen för att avsluta.',
  'Press Ctrl+D again to exit.': 'Tryck på Ctrl+D igen för att avsluta.',
  'Press Esc again to clear.': 'Tryck på Esc igen för att rensa.',
  'Ctrl+Q to queue · ↑ to edit queued messages':
    'Ctrl+Q lägg i kö · ↑ redigera köade meddelanden',
  'Enter to steer · Ctrl+Q to queue': 'Enter styr · Ctrl+Q lägg i kö',
  '{{count}} queued': '{{count}} i kö',
  'Queue message for the next turn': 'Lägg meddelande i kö till nästa omgång',

  // ============================================================================
  // MCP Status
  // ============================================================================
  'No MCP servers configured.': 'Inga MCP-servrar är konfigurerade.',
  '◌ MCP servers are starting up ({{count}} initializing)...':
    '◌ MCP-servrar startar ({{count}} initieras)...',
  'Note: First startup may take longer. Tool availability will update automatically.':
    'Obs: Första starten kan ta längre tid. Tillgängliga verktyg uppdateras automatiskt.',
  'Configured MCP servers:': 'Konfigurerade MCP-servrar:',
  Ready: 'Redo',
  'Starting... (first startup may take longer)':
    'Startar... (första starten kan ta längre tid)',
  Disconnected: 'Frånkopplad',
  '{{count}} tool': '{{count}} verktyg',
  '{{count}} tools': '{{count}} verktyg',
  '{{count}} prompt': '{{count}} prompt',
  '{{count}} prompts': '{{count}} prompter',
  '(from {{extensionName}})': '(från {{extensionName}})',
  OAuth: 'OAuth',
  'OAuth expired': 'OAuth har löpt ut',
  'OAuth not authenticated': 'OAuth är inte autentiserad',
  'tools and prompts will appear when ready':
    'verktyg och prompter visas när de är redo',
  '{{count}} tools cached': 'Cachade verktyg: {{count}}',
  'Tools:': 'Verktyg:',
  'Parameters:': 'Parametrar:',
  'Prompts:': 'Prompter:',
  'Resources:': 'Resurser:',
  Blocked: 'Blockerad',
  '★ Tips:': '★ Tips:',
  Use: 'Använd',
  'to show server and tool descriptions':
    'för att visa beskrivningar av servrar och verktyg',
  'to show tool parameter schemas': 'för att visa parameterscheman för verktyg',
  'to hide descriptions': 'för att dölja beskrivningar',
  'to authenticate with OAuth-enabled servers':
    'för att autentisera mot OAuth-aktiverade servrar',
  Press: 'Tryck på',
  'to toggle tool descriptions on/off':
    'för att slå på eller av verktygsbeskrivningar',
  "Starting OAuth authentication for MCP server '{{name}}'...":
    "Startar OAuth-autentisering för MCP-servern '{{name}}'...",
  // ============================================================================
  // Startup Tips
  // ============================================================================
  'Tips:': 'Tips:',
  'Use /compress when the conversation gets long to summarize history and free up context.':
    'Använd /compress när konversationen blir lång för att sammanfatta historiken och frigöra kontext.',
  'Start a fresh idea with /clear or /new; the previous session stays available in history.':
    'Börja på en ny idé med /clear eller /new; föregående session finns kvar i historiken.',
  'Use /bug to submit issues to the maintainers when something goes off.':
    'Använd /bug för att rapportera problem till utvecklarna när något går fel.',
  'Switch auth type quickly with /auth.':
    'Byt autentiseringstyp snabbt med /auth.',
  'You can run any shell commands from Qwen Code using ! (e.g. !ls).':
    'Du kan köra valfria shell-kommandon inifrån Qwen Code med ! (t.ex. !ls).',
  'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.':
    'Skriv / för att öppna kommandomenyn; Tab autokompletterar snedstreckskommandon och sparade prompter.',
  'You can resume a previous conversation by running qwen --continue or qwen --resume.':
    'Du kan återuppta en tidigare konversation genom att köra qwen --continue eller qwen --resume.',
  'You can switch permission mode quickly with Shift+Tab or /approval-mode.':
    'Du kan byta behörighetsläge snabbt med Skift+Tab eller /approval-mode.',
  'You can switch permission mode quickly with Tab or /approval-mode.':
    'Du kan byta behörighetsläge snabbt med Tab eller /approval-mode.',
  'Try /insight to generate personalized insights from your chat history.':
    'Prova /insight för att skapa personliga insikter från din chatthistorik.',
  'Add a QWEN.md file to give Qwen Code persistent project context.':
    'Lägg till en QWEN.md-fil för att ge Qwen Code beständig projektkontext.',
  'Use /btw to ask a quick side question without disrupting the conversation.':
    'Använd /btw för att ställa en snabb sidofråga utan att störa konversationen.',
  'Context is almost full! Run /compress now or start /new to continue.':
    'Kontexten är nästan full! Kör /compress nu eller starta /new för att fortsätta.',
  'Context is getting full. Use /compress to free up space.':
    'Kontexten börjar bli full. Använd /compress för att frigöra utrymme.',
  'Long conversation? /compress summarizes history to free context.':
    'Lång konversation? /compress sammanfattar historiken för att frigöra kontext.',

  // ============================================================================
  // Exit Screen / Stats
  // ============================================================================
  'Agent powering down. Goodbye!': 'Agenten stänger ner. Hej då!',
  'To continue this session, run': 'För att fortsätta den här sessionen, kör',
  'Interaction Summary': 'Interaktionssammanfattning',
  'Session ID:': 'Sessions-ID:',
  'Tool Calls:': 'Verktygsanrop:',
  'Success Rate:': 'Andel lyckade:',
  'User Agreement:': 'Användargodkännande:',
  reviewed: 'granskade',
  'Code Changes:': 'Kodändringar:',
  Performance: 'Prestanda',
  'Generation Metrics': 'Genereringsmått',
  'Latest Request': 'Senaste förfrågan',
  'Generation Time': 'Genereringstid',
  'Average TTFT': 'Genomsnittlig TTFT',
  'Session TPS': 'Sessions-TPS',
  'Wall Time:': 'Total tid:',
  'Agent Active:': 'Agent aktiv:',
  'API Time:': 'API-tid:',
  'Tool Time:': 'Verktygstid:',
  'Session Stats': 'Sessionsstatistik',
  'Model Usage': 'Modellanvändning',
  Reqs: 'Anrop',
  'Input Tokens': 'Indata-tokens',
  'Output Tokens': 'Utdata-tokens',
  'Output (incl. Reasoning)': 'Utdata (inkl. resonemang)',
  'Savings Highlight:': 'Besparingar:',
  'of input tokens were served from the cache, reducing costs.':
    'av indata-tokens hämtades från cachen, vilket minskar kostnaderna.',
  'Tip: For a full token breakdown, run `/stats model`.':
    'Tips: För en fullständig tokenfördelning, kör `/stats model`.',
  'Model Stats For Nerds': 'Modellstatistik för nördar',
  'Tool Stats For Nerds': 'Verktygsstatistik för nördar',
  Metric: 'Mått',
  API: 'API',
  Requests: 'Förfrågningar',
  Errors: 'Fel',
  'Avg Latency': 'Snittlatens',
  Tokens: 'Tokens',
  Total: 'Totalt',
  Prompt: 'Prompt',
  Cached: 'Cachat',
  Thoughts: 'Resonemang',
  Output: 'Utdata',
  'No API calls have been made in this session.':
    'Inga API-anrop har gjorts i den här sessionen.',
  'Tool Name': 'Verktygsnamn',
  Calls: 'Anrop',
  'Success Rate': 'Andel lyckade',
  'Avg Duration': 'Snittid',
  'User Decision Summary': 'Sammanfattning av användarbeslut',
  'Total Reviewed Suggestions:': 'Totalt antal granskade förslag:',
  ' » Accepted:': ' » Godkända:',
  ' » Rejected:': ' » Avvisade:',
  ' » Modified:': ' » Ändrade:',
  ' Overall Agreement Rate:': ' Övergripande godkännandegrad:',
  'No tool calls have been made in this session.':
    'Inga verktygsanrop har gjorts i den här sessionen.',
  'Session start time is unavailable, cannot calculate stats.':
    'Starttiden för sessionen är otillgänglig; kan inte beräkna statistik.',

  // ============================================================================
  // Command Format Migration
  // ============================================================================
  'Command Format Migration': 'Migrering av kommandoformat',
  'Found {{count}} TOML command file:': 'Hittade {{count}} TOML-kommandofil:',
  'Found {{count}} TOML command files:':
    'Hittade {{count}} TOML-kommandofiler:',
  'Current tasks': 'Aktuella uppgifter',
  'Background tasks': 'Bakgrundsuppgifter',
  'No tasks currently running': 'Inga uppgifter körs just nu',
  'No entry to show.': 'Ingen post att visa.',
  'needs approval': 'kräver godkännande',
  'Large workflow': 'Stort arbetsflöde',
  'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).':
    'Stort arbetsflöde: {{agents}} agenter schemalagda (varningsgräns {{cap}}).',
  'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).':
    'Stort arbetsflöde: ~{{tokens}} utdata-tokens beräknade (varningsgräns {{cap}}).',
  'rejected — edit config to re-approve':
    'avvisad — redigera konfigurationen för att godkänna igen',
  'Background agent needs approval': 'Bakgrundsagent kräver godkännande',
  'Approve or deny the request above': 'Godkänn eller neka begäran ovan',
  'from nested agent': 'från kapslad agent',
  Running: 'Körs',
  Pausing: 'Pausar',
  Paused: 'Pausad',
  'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.':
    'Pausningen är kooperativ; pågående arbete kan slutföras innan arbetsflödet pausas. Ett agentanrop som väntar på ett verktygsgodkännande håller körningen i det här tillståndet och räknas fortfarande mot tidsgränsen tills godkännandet besvaras.',
  'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.':
    'Pausad: inga nya agenter startas; skriptkod mellan agentanrop fortsätter att köras. Tryck på p för att återuppta. /clear, /branch och sessionsbyte avbryter pausade körningar.',
  'Pause/resume was rejected; the workflow state changed. Try again.':
    'Paus/återupptagning avvisades eftersom arbetsflödets tillstånd ändrades. Försök igen.',
  'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.':
    'Tips: använd `/workflows p <runId>` eller Bakgrundsuppgifter + p för att kooperativt pausa eller återuppta; använd `/workflows <runId>` för detaljer.',
  Completed: 'Slutförd',
  Failed: 'Misslyckades',
  Stopped: 'Stoppad',
  Shell: 'Shell',
  Monitor: 'Övervakare',
  Command: 'Kommando',
  Dream: 'Dream',
  '[dream] memory consolidation': '[dream] minneskonsolidering',
  '[dream] memory consolidation (reviewing {{count}} session)':
    '[dream] minneskonsolidering (granskar {{count}} session)',
  '[dream] memory consolidation (reviewing {{count}} sessions)':
    '[dream] minneskonsolidering (granskar {{count}} sessioner)',
  '{{count}} session': '{{count}} session',
  '{{count}} sessions': '{{count}} sessioner',
  '{{count}} topic': '{{count}} ämne',
  '{{count}} topics': '{{count}} ämnen',
  '{{count}} tokens': '{{count}} tokens',
  '{{count}} tool call': '{{count}} verktygsanrop',
  '{{count}} tool calls': '{{count}} verktygsanrop',
  '{{count}} event': '{{count}} händelse',
  '{{count}} events': '{{count}} händelser',
  '{{count}} dropped': 'Bortfall: {{count}}',
  'pid {{pid}}': 'PID {{pid}}',
  'exit {{exitCode}}': 'slutkod {{exitCode}}',
  'Sessions reviewing': 'Sessioner som granskas',
  Progress: 'Framsteg',
  'Resume blocked': 'Återupptagning blockerad',
  'Working dir': 'Arbetskatalog',
  'Output file': 'Utdatafil',
  'Topics touched ({{count}})': 'Berörda ämnen ({{count}})',
  '{{count}} more': '{{count}} till',
  'Lock release warning': 'Varning vid frigöring av lås',
  'Metadata write warning': 'Varning vid skrivning av metadata',
  "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.":
    'Efterföljande dream-körningar kan hoppas över som låsta tills nästa sessions rensning av inaktuella filer tar bort filen.',
  "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.":
    'Schemaläggaren registrerade inte tidsstämpeln för den här dream-körningen; nästa dream-cykel kan starta tidigare än vanligt.',
  '... and {{count}} more': '... och {{count}} till',
  'The TOML format is deprecated. Would you like to migrate them to Markdown format?':
    'TOML-formatet är utfasat. Vill du migrera dem till Markdown-format?',
  '(Backups will be created and original files will be preserved)':
    '(Säkerhetskopior skapas och originalfilerna behålls)',

  // ============================================================================
  // Loading Phrases
  // ============================================================================
  'Waiting for user confirmation...':
    'Väntar på bekräftelse från användaren...',
  // ============================================================================
  // Loading Phrases
  // ============================================================================

  // ============================================================================
  // Extension Settings Input
  // ============================================================================
  'Enter value...': 'Ange värde...',
  'Enter sensitive value...': 'Ange känsligt värde...',
  'Press Enter to submit, Escape to cancel':
    'Tryck på Enter för att skicka, Escape för att avbryta',

  // ============================================================================
  // Command Migration Tool
  // ============================================================================
  'Markdown file already exists: {{filename}}':
    'Markdown-filen finns redan: {{filename}}',
  'TOML Command Format Deprecation Notice':
    'Meddelande om utfasning av TOML-kommandoformat',
  'Found {{count}} command file(s) in TOML format:':
    'Hittade {{count}} kommandofil(er) i TOML-format:',
  'The TOML format for commands is being deprecated in favor of Markdown format.':
    'TOML-formatet för kommandon fasas ut till förmån för Markdown-format.',
  'Markdown format is more readable and easier to edit.':
    'Markdown-formatet är mer lättläst och enklare att redigera.',
  'You can migrate these files automatically using:':
    'Du kan migrera filerna automatiskt med:',
  'Or manually convert each file:': 'Eller konvertera varje fil manuellt:',
  'TOML: prompt = "..." / description = "..."':
    'TOML: prompt = "..." / description = "..."',
  'Markdown: YAML frontmatter + content':
    'Markdown: YAML-frontmatter + innehåll',
  'The migration tool will:': 'Migreringsverktyget kommer att:',
  'Convert TOML files to Markdown': 'Konvertera TOML-filer till Markdown',
  'Create backups of original files':
    'Skapa säkerhetskopior av originalfilerna',
  'Preserve all command functionality': 'Bevara all kommandofunktionalitet',
  'TOML format will continue to work for now, but migration is recommended.':
    'TOML-formatet fortsätter att fungera tills vidare, men migrering rekommenderas.',

  // ============================================================================
  // Extensions - Explore Command
  // ============================================================================
  'Open extensions page in your browser': 'Öppna tilläggssidan i webbläsaren',
  'Unknown extensions source: {{source}}.': 'Okänd tilläggskälla: {{source}}.',
  'Would open extensions page in your browser: {{url}} (skipped in test environment)':
    'Skulle öppna tilläggssidan i webbläsaren: {{url}} (överhoppad i testmiljö)',
  'View available extensions at {{url}}':
    'Visa tillgängliga tillägg på {{url}}',
  'Opening extensions page in your browser: {{url}}':
    'Öppnar tilläggssidan i webbläsaren: {{url}}',
  'Failed to open browser. Check out the extensions gallery at {{url}}':
    'Kunde inte öppna webbläsaren. Besök tilläggsgalleriet på {{url}}',
  'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})':
    'Försöker igen om {{seconds}} s… (försök {{attempt}}/{{maxRetries}})',
  'Press Ctrl+Y to retry': 'Tryck på Ctrl+Y för att försöka igen',
  'No failed request to retry.': 'Ingen misslyckad förfrågan att försöka igen.',
  'to retry last request': 'för att försöka skicka senaste förfrågan igen',
  'to queue for the next turn': 'för att lägga i kö till nästa omgång',

  // ============================================================================
  // Coding Plan Authentication
  // ============================================================================
  'API key cannot be empty.': 'API-nyckeln får inte vara tom.',
  'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.':
    'Ogiltig API-nyckel. API-nycklar för Coding Plan börjar med "sk-sp-". Kontrollera nyckeln.',
  'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.':
    'Ogiltig API-nyckel. Nycklar för pay-as-you-go börjar med "sk-" eller "sk-ws-". Nycklar för Token Plan ("sk-sp-") kräver alternativet Token Plan i stället.',
  'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.':
    'Ogiltig API-nyckel. API-nycklar för Token Plan börjar med "sk-sp-". Generera en i konsolen för Token Plan, eller använd alternativet Standard API Key för en pay-as-you-go-nyckel.',
  'You can get your Coding Plan API key here':
    'Du kan hämta din API-nyckel för Coding Plan här',
  'You can get your Token Plan API key here':
    'Du kan hämta din API-nyckel för Token Plan här',
  'API key is stored in settings.env. You can migrate it to a .env file for better security.':
    'API-nyckeln lagras i settings.env. Du kan migrera den till en .env-fil för bättre säkerhet.',
  'New model configurations are available for Alibaba Cloud Coding Plan. Update now?':
    'Nya modellkonfigurationer är tillgängliga för Alibaba Cloud Coding Plan. Vill du uppdatera nu?',
  'Coding Plan configuration updated successfully. New models are now available.':
    'Konfigurationen för Coding Plan uppdaterades. Nya modeller är nu tillgängliga.',
  'Coding Plan API key not found. Please re-authenticate with Coding Plan.':
    'API-nyckel för Coding Plan hittades inte. Autentisera dig på nytt med Coding Plan.',
  'Failed to update Coding Plan configuration: {{message}}':
    'Kunde inte uppdatera konfigurationen för Coding Plan: {{message}}',

  // ============================================================================
  // Custom API Key Configuration
  // ============================================================================
  'You can configure your API key and models in settings.json':
    'Du kan konfigurera din API-nyckel och dina modeller i settings.json',
  'Refer to the documentation for setup instructions':
    'Se dokumentationen för installationsanvisningar',

  // ============================================================================
  // Auth Dialog - View Titles and Labels
  // ============================================================================
  'Coding Plan': 'Coding Plan',
  QwenCloud: 'QwenCloud',
  'QwenCloud · Access Method': 'QwenCloud · åtkomstmetod',
  'Official recommended setup: Token Plan or Standard API Key':
    'Officiellt rekommenderad konfiguration: Token Plan eller standard-API-nyckel',
  'Pay-as-you-go · Connect with an existing platform API key':
    'Betala per förbrukning · Anslut med en befintlig plattforms-API-nyckel',
  'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)':
    'Prenumeration med månatlig kreditkvot · Dedikerad slutpunkt (Personal- och Team-utgåvor)',
  'China — 千问AI平台': 'Kina — 千问AI平台',
  'International — QwenCloud': 'Internationellt — QwenCloud',
  Platform: 'Plattform',
  Custom: 'Anpassad',
  'Select Region for Coding Plan': 'Välj region för Coding Plan',
  'Choose based on where your account is registered':
    'Välj utifrån var ditt konto är registrerat',
  'Enter Coding Plan API Key': 'Ange API-nyckel för Coding Plan',
  'Enter Token Plan API Key': 'Ange API-nyckel för Token Plan',

  // ============================================================================
  // Coding Plan International Updates
  // ============================================================================
  'New model configurations are available for {{region}}. Update now?':
    'Nya modellkonfigurationer är tillgängliga för {{region}}. Vill du uppdatera nu?',
  '{{region}} configuration updated successfully. Model switched to "{{model}}".':
    'Konfigurationen för {{region}} uppdaterades. Modellen byttes till "{{model}}".',
  // ============================================================================
  // Context Usage Component
  // ============================================================================
  'Context Usage': 'Kontextanvändning',
  '% used': '% använt',
  '% context used': '% kontext använd',
  'Context exceeds limit! Use /compress or /clear to reduce.':
    'Kontexten överskrider gränsen! Använd /compress eller /clear för att minska den.',
  'No API response yet. Send a message to see actual usage.':
    'Inget API-svar ännu. Skicka ett meddelande för att se faktisk användning.',
  'Estimated usage, including the conversation':
    'Uppskattad användning, inklusive konversationen',
  'No provider usage yet. These are local estimates, including the conversation.':
    'Ingen användningsdata från leverantören ännu. Detta är lokala uppskattningar inklusive konversationen.',
  'Estimated pre-conversation overhead':
    'Uppskattad grundkostnad före konversationen',
  'Context window': 'Kontextfönster',
  tokens: 'tokens',
  Used: 'Använt',
  Free: 'Ledigt',
  'Autocompact buffer': 'Komprimeringsbuffert',
  'Usage by category': 'Användning per kategori',
  'System prompt': 'Systemprompt',
  'Built-in tools': 'Inbyggda verktyg',
  'MCP tools': 'MCP-verktyg',
  'Instruction files': 'Instruktionsfiler',
  'Auto memory': 'Autominne',
  'Memory files': 'Minnesfiler',
  Skills: 'Färdigheter',
  Messages: 'Meddelanden',
  'Startup context': 'Startkontext',
  Unattributed: 'Otilldelat',
  'Cached prefix': 'Cachat prefix',
  'Run /context detail for per-item breakdown.':
    'Kör /context detail för fördelning per objekt.',
  'Show context window usage breakdown. Use "/context detail" for per-item breakdown.':
    'Visa fördelning av kontextfönstrets användning. Använd "/context detail" för fördelning per objekt.',
  'Save the context window for the current model.':
    'Spara kontextfönstret för aktuell modell.',
  'body loaded': 'innehåll inläst',
  memory: 'minne',
  '{{region}} configuration updated successfully.':
    'Konfigurationen för {{region}} uppdaterades.',
  'Authenticated successfully with {{region}}. API key and model configs saved to settings.json.':
    'Autentiserade mot {{region}}. API-nyckel och modellkonfigurationer sparades i settings.json.',
  'Tip: Use /model to switch between available Coding Plan models.':
    'Tips: Använd /model för att växla mellan tillgängliga modeller i Coding Plan.',
  'Type something...': 'Skriv något...',
  Submit: 'Skicka',
  'Submit answers': 'Skicka svar',
  Cancel: 'Avbryt',
  'Your answers:': 'Dina svar:',
  '(not answered)': '(ej besvarad)',
  '(Recommended)': '(Rekommenderas)',
  'Ready to submit your answers?': 'Redo att skicka dina svar?',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select':
    '↑/↓: Navigera | ←/→: Byt flik | Enter: Välj',
  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navigera | ←/→: Byt flik | Mellanslag: Växla | Enter: Bekräfta | Esc: Avbryt',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel':
    '↑/↓: Navigera | ←/→: Byt flik | Enter: Välj | Esc: Avbryt',
  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navigera | Mellanslag: Växla | Enter: Bekräfta | Esc: Avbryt',
  '↑/↓: Navigate | Enter: Select | Esc: Cancel':
    '↑/↓: Navigera | Enter: Välj | Esc: Avbryt',
  'Authenticate using Qwen OAuth': 'Autentisera med Qwen OAuth',
  'Authenticate using Alibaba Cloud Coding Plan':
    'Autentisera med Alibaba Cloud Coding Plan',
  'Region for Coding Plan (china/global)':
    'Region för Coding Plan (china/global)',
  'API key for Coding Plan': 'API-nyckel för Coding Plan',
  'Show current authentication status': 'Visa aktuell autentiseringsstatus',
  'Authentication completed successfully.': 'Autentiseringen slutfördes.',
  'Starting Qwen OAuth authentication...':
    'Startar Qwen OAuth-autentisering...',
  'Successfully authenticated with Qwen OAuth.':
    'Autentiserade med Qwen OAuth.',
  'Failed to authenticate with Qwen OAuth: {{error}}':
    'Autentiseringen med Qwen OAuth misslyckades: {{error}}',
  'Processing Alibaba Cloud Coding Plan authentication...':
    'Bearbetar autentisering för Alibaba Cloud Coding Plan...',
  'Successfully authenticated with Alibaba Cloud Coding Plan.':
    'Autentiserade med Alibaba Cloud Coding Plan.',
  'Failed to authenticate with Coding Plan: {{error}}':
    'Autentiseringen med Coding Plan misslyckades: {{error}}',
  '中国 (China)': '中国 (Kina)',
  '阿里云百炼 (aliyun.com)': '阿里云百炼 (aliyun.com)',
  'Get or set any setting by dot-path key':
    'Hämta eller ange valfri inställning med punktseparerad nyckel',
  'Invalid boolean value: "{{value}}". Use "true" or "false".':
    'Ogiltigt booleskt värde: "{{value}}". Använd "true" eller "false".',
  'Cannot toggle a number setting. Provide a value: key=<number>.':
    'Kan inte växla en numerisk inställning. Ange ett värde: key=<number>.',
  'Invalid number value: "{{value}}".': 'Ogiltigt talvärde: "{{value}}".',
  'Cannot toggle a string setting. Provide a value: key=<value>.':
    'Kan inte växla en stränginställning. Ange ett värde: key=<value>.',
  'Cannot toggle an enum setting. Provide one of: {{options}}.':
    'Kan inte växla en uppräkningsinställning. Ange något av: {{options}}.',
  'Invalid enum value: "{{value}}". Valid values: {{options}}.':
    'Ogiltigt uppräkningsvärde: "{{value}}". Giltiga värden: {{options}}.',
  'Setting "{{type}}" type cannot be set via /config. Edit settings.json directly.':
    'Inställningar av typen "{{type}}" kan inte anges via /config. Redigera settings.json direkt.',
  'Unsupported setting type: "{{type}}".':
    'Inställningstypen "{{type}}" stöds inte.',
  'Available settings:': 'Tillgängliga inställningar:',
  'Unknown setting key: "{{key}}". Did you mean "{{suggestion}}"?':
    'Okänd inställningsnyckel: "{{key}}". Menade du "{{suggestion}}"?',
  'Unknown setting key: "{{key}}".': 'Okänd inställningsnyckel: "{{key}}".',
  'Failed to set "{{key}}": {{error}}': 'Kunde inte ange "{{key}}": {{error}}',
  'Set {{key}} = {{value}}': 'Angav {{key}} = {{value}}',
  '(This setting requires a restart to take effect.)':
    '(Den här inställningen kräver omstart för att träda i kraft.)',
  '(Security-sensitive setting — verify you are not exposing credentials.)':
    '(Säkerhetskänslig inställning — kontrollera att du inte exponerar inloggningsuppgifter.)',
  'Setting tools.approvalMode to "yolo" is blocked via /config for security reasons. Edit settings.json directly if you understand the risks.':
    'Att ange tools.approvalMode till "yolo" via /config är blockerat av säkerhetsskäl. Redigera settings.json direkt om du förstår riskerna.',
  '(empty)': '(tom)',
  Global: 'Globalt',
  'Alibaba Cloud (alibabacloud.com)': 'Alibaba Cloud (alibabacloud.com)',
  'Select region for Coding Plan:': 'Välj region för Coding Plan:',
  'Enter your Coding Plan API key: ': 'Ange din API-nyckel för Coding Plan: ',
  'Select authentication method:': 'Välj autentiseringsmetod:',
  '\n=== Authentication Status ===\n': '\n=== Autentiseringsstatus ===\n',
  '⚠  No authentication method configured.\n':
    '⚠  Ingen autentiseringsmetod är konfigurerad.\n',
  'Run one of the following commands to get started:\n':
    'Kör något av följande kommandon för att komma igång:\n',
  '  qwen auth qwen-oauth     - Authenticate with Qwen OAuth (discontinued)':
    '  qwen auth qwen-oauth     - Autentisera med Qwen OAuth (avvecklad)',
  'Or simply run:': 'Eller kör helt enkelt:',
  '  qwen auth                - Interactive authentication setup\n':
    '  qwen auth                - Interaktiv autentiseringskonfiguration\n',
  '✓ Authentication Method: Qwen OAuth': '✓ Autentiseringsmetod: Qwen OAuth',
  '  Type: Free tier (discontinued 2026-04-15)':
    '  Typ: Gratisnivå (avvecklad 2026-04-15)',
  '  Limit: No longer available': '  Gräns: Inte längre tillgänglig',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.':
    'Gratisnivån för Qwen OAuth avvecklades 2026-04-15. Kör /auth för att byta till Coding Plan, OpenRouter, Fireworks AI eller en annan leverantör.',
  '✓ Authentication Method: Alibaba Cloud Coding Plan':
    '✓ Autentiseringsmetod: Alibaba Cloud Coding Plan',
  '中国 (China) - 阿里云百炼': '中国 (Kina) - 阿里云百炼',
  'Global - Alibaba Cloud': 'Globalt - Alibaba Cloud',
  '  Region: {{region}}': '  Region: {{region}}',
  '  Current Model: {{model}}': '  Aktuell modell: {{model}}',
  '  Config Version: {{version}}': '  Konfigurationsversion: {{version}}',
  '  Status: API key configured\n': '  Status: API-nyckel konfigurerad\n',
  '⚠  Authentication Method: Alibaba Cloud Coding Plan (Incomplete)':
    '⚠  Autentiseringsmetod: Alibaba Cloud Coding Plan (ofullständig)',
  '  Issue: API key not found in environment or settings\n':
    '  Problem: API-nyckel hittades inte i miljön eller inställningarna\n',
  '  Run `qwen auth coding-plan` to re-configure.\n':
    '  Kör `qwen auth coding-plan` för att konfigurera igen.\n',
  '✓ Authentication Method: {{type}}': '✓ Autentiseringsmetod: {{type}}',
  '  Status: Configured\n': '  Status: Konfigurerad\n',
  'Failed to check authentication status: {{error}}':
    'Kunde inte kontrollera autentiseringsstatus: {{error}}',
  'Select an option:': 'Välj ett alternativ:',
  'Raw mode not available. Please run in an interactive terminal.':
    'Råläge är inte tillgängligt. Kör i en interaktiv terminal.',
  '(Use ↑ ↓ arrows to navigate, Enter to select, Ctrl+C to exit)\n':
    '(Använd ↑ ↓-pilarna för att navigera, Enter för att välja, Ctrl+C för att avsluta)\n',
  'Switch to plan mode or exit plan mode':
    'Växla till eller avsluta planeringsläge',
  'Set how hard reasoning-capable models think ({{tiers}}); mapped and clamped per provider.':
    'Ange hur djupt resonerande modeller ska tänka ({{tiers}}); mappas och begränsas per leverantör.',
  'Choose the output style that shapes how responses are written ({{styles}}, or a custom style name).':
    'Välj utdatastil som styr hur svar skrivs ({{styles}}, eller ett eget stilnamn).',
  'It is saved but does not apply while this workspace is untrusted.':
    'Inställningen sparas men tillämpas inte medan arbetsytan är obetrodd.',
  'Set or control a session goal': 'Ange eller styr ett sessionsmål',
  'Exited plan mode. Previous approval mode restored.':
    'Avslutade planeringsläge. Föregående godkännandeläge återställdes.',
  'Enabled plan mode. The agent will analyze and plan without executing tools.':
    'Aktiverade planeringsläge. Agenten analyserar och planerar utan att köra verktyg.',
  'Already in plan mode. Use "/plan exit" to exit plan mode.':
    'Redan i planeringsläge. Använd "/plan exit" för att lämna planeringsläget.',
  'Not in plan mode. Use "/plan" to enter plan mode first.':
    'Inte i planeringsläge. Använd "/plan" för att aktivera planeringsläge först.',
  "Set up Qwen Code's status line UI": 'Konfigurera statusraden i Qwen Code',

  // === Core: added from PR #3328 ===
  'Open the memory manager.': 'Öppna minneshanteraren.',
  'Show current process memory diagnostics':
    'Visa minnesdiagnostik för aktuell process',
  'Record a CPU profile for Chrome DevTools analysis':
    'Spela in en CPU-profil för analys i Chrome DevTools',
  'Roll back a standalone update to the previous version':
    'Återställ en fristående uppdatering till föregående version',
  'Rollback is not available in ACP mode.':
    'Återställning är inte tillgänglig i ACP-läge.',
  'Rollback is only available for standalone installations.':
    'Återställning är endast tillgänglig för fristående installationer.',
  'Rollback successful. Restart your terminal to use the previous version.':
    'Återställningen lyckades. Starta om terminalen för att använda föregående version.',
  'Rollback failed:': 'Återställningen misslyckades:',
  'Rollback on Windows requires manual intervention. Rename qwen-code.old to qwen-code in your installation directory.':
    'Återställning i Windows kräver manuell åtgärd. Byt namn på qwen-code.old till qwen-code i din installationskatalog.',
  'Save a durable memory to the memory system.':
    'Spara ett beständigt minne i minnessystemet.',
  'Ask a quick side question without affecting the main conversation':
    'Ställ en snabb sidofråga utan att påverka huvudkonversationen',
  'Get a second opinion on the current conversation from a reviewer model':
    'Få en andra bedömning av den aktuella konversationen från en granskningsmodell',
  'Configure the Advisor model': 'Konfigurera rådgivarmodellen',
  'Disable Advisor': 'Inaktivera rådgivare',
  'Select Advisor Model': 'Välj rådgivarmodell',
  'Advisor disabled': 'Rådgivare inaktiverad',
  'Advisor set to {{model}}': 'Rådgivare inställd på {{model}}',
  'Selected Advisor model is unavailable.':
    'Den valda rådgivarmodellen är otillgänglig.',
  'Advisor configuration is unavailable.':
    'Konfiguration för rådgivare är otillgänglig.',
  'Consulting advisor...': 'Rådfrågar rådgivaren...',
  'Advisor review failed: {{error}}':
    'Rådgivargranskningen misslyckades: {{error}}',
  'No conversation context available for /advisor':
    'Ingen konversationskontext tillgänglig för /advisor',
  'No conversation context available for /btw':
    'Ingen konversationskontext tillgänglig för /btw',
  'Focus too long (max {{max}} chars)':
    'Fokus är för långt (max {{max}} tecken)',
  'Another operation is in progress, wait for it to complete before running /advisor':
    'En annan åtgärd pågår, vänta tills den är klar innan du kör /advisor',
  'No response received.': 'Inget svar mottogs.',
  'No model configured.': 'Ingen modell är konfigurerad.',
  'Manage Arena sessions': 'Hantera Arena-sessioner',
  'Start an Arena session with multiple models competing on the same task':
    'Starta en Arena-session där flera modeller tävlar om samma uppgift',
  'Stop the current Arena session': 'Stoppa den aktuella Arena-sessionen',
  'Show the current Arena session status':
    'Visa status för den aktuella Arena-sessionen',
  'Select a model result and merge its diff into the current workspace':
    'Välj ett modellresultat och slå samman dess diff i aktuell arbetsyta',
  'No running Arena session found.': 'Ingen pågående Arena-session hittades.',
  'No Arena session found. Start one with /arena start.':
    'Ingen Arena-session hittades. Starta en med /arena start.',
  'Arena session is still running. Wait for it to complete or use /arena stop first.':
    'Arena-sessionen körs fortfarande. Vänta tills den är klar eller använd /arena stop först.',
  'No successful agent results to select from. All agents failed or were cancelled.':
    'Inga lyckade agentresultat att välja bland. Alla agenter misslyckades eller avbröts.',
  'Use /arena stop to end the session.':
    'Använd /arena stop för att avsluta sessionen.',
  'No idle agent found matching "{{name}}".':
    'Ingen vilande agent hittades som matchar "{{name}}".',
  'Failed to apply changes from {{label}}: {{error}}':
    'Kunde inte verkställa ändringar från {{label}}: {{error}}',
  'Applied changes from {{label}} to workspace. Arena session complete.':
    'Verkställde ändringar från {{label}} i arbetsytan. Arena-sessionen är klar.',
  'Discard all Arena results and clean up worktrees?':
    'Förkasta alla Arena-resultat och rensa worktrees?',
  'Arena results discarded. All worktrees cleaned up.':
    'Arena-resultaten förkastades. Alla worktrees rensades.',
  'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.':
    'Arena stöds inte i icke-interaktivt läge. Använd interaktivt läge för att starta en Arena-session.',
  'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.':
    'Arena stöds inte i icke-interaktivt läge. Använd interaktivt läge för att stoppa en Arena-session.',
  'Arena is not supported in non-interactive mode.':
    'Arena stöds inte i icke-interaktivt läge.',
  'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.':
    'Det finns redan en Arena-session. Använd /arena stop eller /arena select för att avsluta den innan du startar en ny.',
  'Usage: /arena start --models model1,model2 <task>':
    'Användning: /arena start --models model1,model2 <task>',
  'Models to compete (required, at least 2)':
    'Modeller som ska tävla (obligatoriskt, minst 2)',
  'Format: authType:modelId or just modelId':
    'Format: authType:modelId eller bara modelId',
  'Arena requires at least 2 models. Use --models model1,model2 to specify.':
    'Arena kräver minst 2 modeller. Ange dem med --models model1,model2.',
  'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}':
    'Arena startades med {{count}} agenter för uppgiften: "{{task}}"\nModeller:\n{{modelList}}',
  'Arena panes are running in tmux. Attach with: `{{command}}`':
    'Arena-paneler körs i tmux. Anslut med: `{{command}}`',
  '[{{label}}] failed: {{error}}': '[{{label}}] misslyckades: {{error}}',
  'Loading suggestions...': 'Läser in förslag...',
  'Show per-item context usage breakdown.':
    'Visa fördelning av kontextanvändning per objekt.',
  'No compression needed.': 'Ingen komprimering behövs.',

  // ============================================================================
  // Stats
  // ============================================================================

  // statsCommand non-interactive output
  'Context tokens (prompt / auto / hard): {{prompt}} / {{auto}} / {{hard}}':
    'Kontext-tokens (prompt / auto / hård gräns): {{prompt}} / {{auto}} / {{hard}}',
  'Session duration: {{duration}}': 'Sessionslängd: {{duration}}',
  'Prompts: {{count}}': 'Prompter: {{count}}',
  'API requests: {{count}}': 'API-förfrågningar: {{count}}',
  'Tokens — prompt: {{prompt}}, output: {{output}}':
    'Tokens — prompt: {{prompt}}, utdata: {{output}}',
  'Tool calls: {{total}} ({{success}} ok, {{fail}} fail)':
    'Verktygsanrop: {{total}} ({{success}} ok, {{fail}} fel)',
  'Files: +{{added}} / -{{removed}} lines':
    'Filer: +{{added}} / -{{removed}} rader',
  prompt: 'prompt',
  output: 'utdata',
  cached: 'cachat',
  'Estimated cost: ${{cost}}': 'Uppskattad kostnad: ${{cost}}',
  'No model usage data yet.': 'Ingen data om modellanvändning ännu.',
  'No tool usage data yet.': 'Ingen data om verktygsanvändning ännu.',

  // StatsDialog
  Models: 'Modeller',
  'All time': 'Hela perioden',
  'Last 7 days': 'Senaste 7 dagarna',
  'Last 30 days': 'Senaste 30 dagarna',
  'N/A': 'Ej tillämpligt',
  Sessions: 'Sessioner',
  days: 'dagar',
  Input: 'Indata',
  'Tool calls': 'Verktygsanrop',
  'Code changes': 'Kodändringar',
  Projects: 'Projekt',
  Name: 'Namn',
  Duration: 'Varaktighet',
  'Activity Heatmap': 'Aktivitetskarta',
  'Loading stats...': 'Läser in statistik...',
  '↑ tabs · r to cycle dates · esc to close':
    '↑ flikar · r byt period · Esc stäng',
  Cost: 'Kostnad',
  Less: 'Mindre',
  More: 'Mer',
  '(no data)': '(ingen data)',
  d: 'd',
  h: 'h',
  m: 'm',

  // Stats Dashboard — keyboard hints (not translated)
  'tab · esc': 'tab · esc',
  'tab · r dates · ←→ month · esc': 'tab · r datum · ←→ månad · esc',
  'tab · r dates · esc': 'tab · r datum · esc',

  // Stats Dashboard — labels
  Session: 'Session',
  Activity: 'Aktivitet',
  Efficiency: 'Effektivitet',
  Success: 'Lyckade',
  Today: 'I dag',
  'Cache Hit Rate': 'Cacheträff',
  'Tool Success': 'Lyckade verktyg',
  'Tool Leaderboard': 'Verktygstopplista',
  Time: 'Tid',
  Cache: 'Cache',
  Latency: 'Latens',
  'Code Impact': 'Kodpåverkan',
  'Failed to load stats. Press r to retry.':
    'Kunde inte läsa in statistik. Tryck på r för att försöka igen.',
  net: 'netto',
  streak: 'svit',
  best: 'rekord',
  'Token Trend': 'Tokentrend',
  'In/Out': 'In/Ut',
  'API Requests': 'API-förfrågningar',
  'Tool Calls': 'Verktygsanrop',
  'Success rate': 'Andel lyckade',
  'Code Changes': 'Kodändringar',
  Tool: 'Verktyg',
  reqs: 'anrop',
  in: 'in',
  out: 'ut',

  // Update command
  'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.':
    'Uppdatering till en exakt version kräver en fristående installation. Installera version {{version}} manuellt med din installationsmetod.',
  'Check for Qwen Code updates and install if available':
    'Sök efter uppdateringar av Qwen Code och installera om tillgängligt',
  'Qwen Code update available! {{current}} → {{latest}}':
    'Uppdatering av Qwen Code tillgänglig! {{current}} → {{latest}}',
  'A new version of Qwen Code is available! {{current}} → {{latest}}':
    'En ny version av Qwen Code är tillgänglig! {{current}} → {{latest}}',
  'Qwen Code {{version}} is up to date!':
    'Qwen Code {{version}} är uppdaterat!',
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.':
    'Kunde inte söka efter uppdateringar ({{reason}}). Kontrollera nätverket eller registerkonfigurationen.',
  'Update check skipped ({{reason}}) — run /update to retry.':
    'Uppdateringskontrollen hoppades över ({{reason}}) — kör /update för att försöka igen.',
  'registry did not respond within {{seconds}}s':
    'registret svarade inte inom {{seconds}} s',
  'registry unreachable': 'registret kan inte nås',
  'registry error': 'registerfel',
  'Unable to check for updates: {{reason}}':
    'Kunde inte söka efter uppdateringar: {{reason}}',
  'Update successful! The new version will be used on your next run.':
    'Uppdateringen lyckades! Den nya versionen används nästa gång du startar.',
  'An update is already in progress. Restart Qwen Code when it finishes.':
    'En uppdatering pågår redan. Starta om Qwen Code när den är klar.',
  'Update downloaded. It will be applied after you exit this session.':
    'Uppdateringen har laddats ner. Den installeras när du avslutar den här sessionen.',
  'Update failed: {{error}}': 'Uppdateringen misslyckades: {{error}}',
  'Downloading update...': 'Laddar ner uppdatering...',
  'Update successful! Please restart Qwen Code to use the new version. Switching model providers before restarting may not work correctly.':
    'Uppdateringen lyckades! Starta om Qwen Code för att använda den nya versionen. Att byta modellleverantör före omstart kanske inte fungerar korrekt.',
  'Automatic update failed. Please try updating manually.':
    'Automatisk uppdatering misslyckades. Försök uppdatera manuellt.',
  'Automatic update failed: {{error}}. Re-run the installer to update manually.':
    'Automatisk uppdatering misslyckades: {{error}}. Kör installationsprogrammet igen för att uppdatera manuellt.',
  'Running from a local git clone. Please update with "git pull".':
    'Körs från en lokal Git-klon. Uppdatera med "git pull".',
  'Running via npx, update not applicable.':
    'Körs via npx, uppdatering är inte tillämplig.',
  'Running via pnpx, update not applicable.':
    'Körs via pnpx, uppdatering är inte tillämplig.',
  'Running via bunx, update not applicable.':
    'Körs via bunx, uppdatering är inte tillämplig.',
  'Installed via Homebrew. Please update with "brew upgrade".':
    'Installerat via Homebrew. Uppdatera med "brew upgrade".',
  "Locally installed. Please update via your project's package.json.":
    'Lokalt installerat. Uppdatera via projektets package.json.',
  'Update requires sudo. Please run:': 'Uppdateringen kräver sudo. Kör:',
  'Standalone install detected. Attempting to automatically update now...':
    'Fristående installation upptäckt. Försöker uppdatera automatiskt nu...',
  'Standalone install detected. Please rerun the standalone installer to update:':
    'Fristående installation upptäckt. Kör det fristående installationsprogrammet igen för att uppdatera:',
  'Run the following to update:': 'Kör följande för att uppdatera:',
  'Unable to auto-update this standalone installation. Please reinstall from:':
    'Kan inte uppdatera den här fristående installationen automatiskt. Installera om från:',
  'Manual update required. Please reinstall Qwen Code.':
    'Manuell uppdatering krävs. Installera om Qwen Code.',
  'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.':
    'Den här sessionen använder den anpassade sandlådeavbildningen {{image}}. Uppdatera avbildningen och starta om Qwen Code.',
  'Update Qwen Code on the host, then restart the sandbox.':
    'Uppdatera Qwen Code på värden och starta sedan om sandlådan.',
  'The update will be installed after you exit this session.':
    'Uppdateringen installeras när du avslutar den här sessionen.',
  'Run /update to install the update on the host.':
    'Kör /update för att installera uppdateringen på värden.',
  'Run /update to install the update.':
    'Kör /update för att installera uppdateringen.',
  '⚠️ History gap: earlier conversation was lost before this point (storage interruption) and could not be recovered.':
    '⚠️ Lucka i historiken: tidigare konversation gick förlorad före den här punkten (lagringsavbrott) och kunde inte återställas.',

  // ============================================================================
  // reload-plugins command
  // ============================================================================
  '{{count}} extension': '{{count}} tillägg',
  '{{count}} extensions': '{{count}} tillägg',
  '{{count}} command': '{{count}} kommando',
  '{{count}} commands': '{{count}} kommandon',
  '{{count}} skill': '{{count}} färdighet',
  '{{count}} skills': '{{count}} färdigheter',
  '{{count}} agent': '{{count}} agent',
  '{{count}} agents': '{{count}} agenter',
  '{{count}} workflow': '{{count}} arbetsflöde',
  '{{count}} workflows': '{{count}} arbetsflöden',
  '{{count}} hook': '{{count}} hook',
  '{{count}} hooks': '{{count}} hooks',
  '{{count}} extension MCP server': '{{count}} tilläggs-MCP-server',
  '{{count}} extension MCP servers': '{{count}} tilläggs-MCP-servrar',
  '{{count}} extension LSP server': '{{count}} tilläggs-LSP-server',
  '{{count}} extension LSP servers': '{{count}} tilläggs-LSP-servrar',
  'Reload extension changes from disk':
    'Läs in tilläggsändringar från disk på nytt',
  'Reloaded extensions: {{summary}}': 'Läste in tillägg på nytt: {{summary}}',
  'Reload failed: {{message}}': 'Omläsning misslyckades: {{message}}',
  'Reload failed.': 'Omläsning misslyckades.',
  'Extensions changed on disk. Run /reload-plugins to apply updates.':
    'Tillägg har ändrats på disk. Kör /reload-plugins för att tillämpa uppdateringarna.',
  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.':
    'Kunde inte uppdatera tilläggsinnehåll: {{message}}. Kör /reload-plugins för att tillämpa uppdateringarna.',
  'Failed to refresh extension content. Run /reload-plugins to apply updates.':
    'Kunde inte uppdatera tilläggsinnehåll. Kör /reload-plugins för att tillämpa uppdateringarna.',
  'Extension reload did not complete. Run /reload-plugins to try again.':
    'Omläsningen av tillägg slutfördes inte. Kör /reload-plugins för att försöka igen.',
  'Precondition check': 'Förhandskontroll',
  'Precondition not met — this scheduled run was skipped.':
    'Förhandsvillkoret uppfylldes inte — den här schemalagda körningen hoppades över.',
  'The precondition check was cancelled — this scheduled run was skipped.':
    'Förhandskontrollen avbröts — den här schemalagda körningen hoppades över.',
  'The precondition check was interrupted — this scheduled run was skipped.':
    'Förhandskontrollen stördes — den här schemalagda körningen hoppades över.',
  'The precondition check failed — this scheduled run was skipped.':
    'Förhandskontrollen misslyckades — den här schemalagda körningen hoppades över.',
  'Running this scheduled task in a new session: {{link}}':
    'Kör den här schemalagda uppgiften i en ny session: {{link}}',
  'This scheduled run could not be started: {{error}}':
    'Den här schemalagda körningen kunde inte startas: {{error}}',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording. See the debug log for details.':
    'Sessionsinspelningen stoppades efter ett skrivfel. Nya meddelanden i den påverkade sessionen sparas inte. Kontrollera diskutrymme och behörigheter och starta sedan en ny session för att återuppta inspelningen. Se felsökningsloggen för detaljer.',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.':
    'Sessionsinspelningen stoppades efter ett skrivfel. Nya meddelanden i den påverkade sessionen sparas inte. Kontrollera diskutrymme och behörigheter och kör sedan `/clear` för att starta en ny inspelad session. Se felsökningsloggen för detaljer.',

  // ==========================================================================
  // Auto-skill curator (/curator command)
  // ==========================================================================
  'Maintain project auto-skills based on recent use.':
    'Underhåll projektets autofärdigheter utifrån den senaste användningen.',
  'Show project auto-skill lifecycle status.':
    'Visa livscykelstatus för projektets autofärdigheter.',
  'Run project auto-skill lifecycle maintenance.':
    'Kör livscykelunderhåll för projektets autofärdigheter.',
  'Restore an archived project auto-skill.':
    'Återställ en arkiverad autofärdighet i projektet.',
  'Auto-skill curator': 'Förvaltare för autofärdigheter',
  'Last run: {{time}}': 'Senaste körning: {{time}}',
  'Active: {{count}}': 'Aktiva: {{count}}',
  'Stale: {{count}}': 'Inaktuella: {{count}}',
  'Archived: {{count}}': 'Arkiverade: {{count}}',
  'Stale skills:': 'Inaktuella färdigheter:',
  'Pinned skills:': 'Fästa färdigheter:',
  'Archived skills:': 'Arkiverade färdigheter:',
  'Dry run complete.': 'Testkörningen är klar.',
  'Curator run complete.': 'Förvaltarkörningen är klar.',
  'Checked: {{count}}': 'Kontrollerade: {{count}}',
  'First observed: {{count}}': 'Först observerade: {{count}}',
  'Marked stale: {{count}}': 'Markerade som inaktuella: {{count}}',
  'Reactivated: {{count}}': 'Återaktiverade: {{count}}',
  'Skipped archive collisions: {{count}}':
    'Överhoppade arkiveringskollisioner: {{count}}',
  'Archive candidates:': 'Arkiveringskandidater:',
  'Skipped archive collisions:': 'Överhoppade arkiveringskollisioner:',
  'Skipped rename errors: {{count}}': 'Överhoppade namnbytesfel: {{count}}',
  'Skipped rename errors:': 'Överhoppade namnbytesfel:',
  '{{verb}}: {{count}}': '{{verb}}: {{count}}',
  'Would archive': 'Skulle arkiveras',
  Archived: 'Arkiverade',
  'Failed to read auto-skill curator status: {{message}}':
    'Kunde inte läsa status för autofärdighetsförvaltaren: {{message}}',
  'Usage: /curator run [--dry-run]': 'Användning: /curator run [--dry-run]',
  'Failed to run auto-skill curator: {{message}}':
    'Kunde inte köra autofärdighetsförvaltaren: {{message}}',
  'Usage: /curator restore <directory>':
    'Användning: /curator restore <directory>',
  'Restored auto-skill: {{name}}': 'Återställde autofärdighet: {{name}}',
  'Failed to restore auto-skill: {{message}}':
    'Kunde inte återställa autofärdighet: {{message}}',
  'Exclude an auto-skill from automatic maintenance.':
    'Undanta en autofärdighet från automatiskt underhåll.',
  'Return a pinned auto-skill to automatic maintenance.':
    'Återför en fäst autofärdighet till automatiskt underhåll.',
  'Usage: /curator pin <directory>': 'Användning: /curator pin <directory>',
  'Usage: /curator unpin <directory>': 'Användning: /curator unpin <directory>',
  'Pinned auto-skill: {{name}}': 'Fäste autofärdighet: {{name}}',
  'Unpinned auto-skill: {{name}}':
    'Lossade fästning av autofärdighet: {{name}}',
  'Failed to update auto-skill pin: {{message}}':
    'Kunde inte uppdatera fästning av autofärdighet: {{message}}',
  'Auto-skill curator changes are disabled in safe mode.':
    'Ändringar via autofärdighetsförvaltaren är inaktiverade i säkert läge.',
  'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.':
    'Ändringar via autofärdighetsförvaltaren är endast tillgängliga i betrodda arbetsytor. Gör mappen betrodd via `/trust` och försök igen.',
  'Kept model as {{model}}': 'Behöll modellen {{model}}',
  'Review messages held from other Qwen Code sessions (accept | deny), and manage trusted controllers (controllers | revoke)':
    'Granska väntande meddelanden från andra sessioner i Qwen Code (accept | deny) och hantera betrodda styrenheter (controllers | revoke)',
  'Create a git commit with an AI-drafted message':
    'Skapa en Git-commit med ett AI-skrivet meddelande',
  'Could not request an authorization link. Please try signing in again.':
    'Kunde inte begära en auktoriseringslänk. Försök logga in igen.',
  'Could not complete authorization. Please try signing in again.':
    'Kunde inte slutföra auktoriseringen. Försök logga in igen.',
  'Could not read or save Qwen credentials. Check local file permissions and disk space.':
    'Kunde inte läsa eller spara inloggningsuppgifter för Qwen. Kontrollera lokala filbehörigheter och diskutrymme.',
  'Could not refresh your Qwen session. Please try again.':
    'Kunde inte uppdatera din Qwen-session. Försök igen.',
  'You are signed out locally, but the remote session could not be revoked.':
    'Du är utloggad lokalt, men fjärrsessionen kunde inte återkallas.',
  'Could not remove local Qwen credentials. Check local file permissions.':
    'Kunde inte ta bort lokala inloggningsuppgifter för Qwen. Kontrollera lokala filbehörigheter.',
  'Authorization or access was denied.': 'Auktorisering eller åtkomst nekades.',
  'Too many requests. Please try again later.':
    'För många förfrågningar. Försök igen senare.',
  'The network request failed or timed out.':
    'Nätverksbegäran misslyckades eller överskred tidsgränsen.',
  'The service returned an invalid response.':
    'Tjänsten returnerade ett ogiltigt svar.',
  'Model: {{model}} · Run /usage to see your plan usage':
    'Modell: {{model}} · Kör /usage för att se planförbrukningen',
  'Type your request, or /usage': 'Skriv din begäran, eller /usage',
  'Try:': 'Prova:',
  'Open Qwen subscription plans': 'Öppna prenumerationsplaner för Qwen',
  'Could not open your browser. Visit {{url}}':
    'Kunde inte öppna webbläsaren. Besök {{url}}',
  'Qwen subscription plans: {{url}}': 'Prenumerationsplaner för Qwen: {{url}}',
  'Sign out of your Qwen account': 'Logga ut från ditt Qwen-konto',
  'This connection does not require /logout. Use /auth to switch model providers.':
    'Den här anslutningen kräver inte /logout. Använd /auth för att byta modellleverantör.',
  'This command is only available with Qwen Subscription login. Use /auth to sign in to Qwen Subscription.':
    'Det här kommandot är endast tillgängligt vid inloggning med Qwen-prenumeration. Använd /auth för att logga in med Qwen-prenumeration.',
  'Wait for the current response to finish before signing out.':
    'Vänta tills det aktuella svaret är klart innan du loggar ut.',
  'You are signed out, but the saved authentication selection could not be cleared.':
    'Du är utloggad, men det sparade autentiseringsvalet kunde inte rensas.',
  'Signed out of Qwen. Use /auth to sign in with another account.':
    'Utloggad från Qwen. Använd /auth för att logga in med ett annat konto.',
  'Tip: Run /usage to see your plan usage.':
    'Tips: Kör /usage för att se din planförbrukning.',
  'Copied to clipboard': 'Kopierat till urklipp',
  'Copy failed': 'Kopiering misslyckades',
  '(API error: {{error}})': '(API-fel: {{error}})',
  'API error': 'API-fel',
  '{{reason}} · retrying in {{seconds}}s · attempt {{attempt}}/{{max}}':
    '{{reason}} · försöker igen om {{seconds}} s · försök {{attempt}}/{{max}}',
  '←/→ browse earlier answers': '←/→ bläddra bland tidigare svar',
  'c copy': 'c kopiera',
  'x clear history': 'x rensa historik',
  'Tip: Use /btw to ask a quick side question without interrupting the current work':
    'Tips: Använd /btw för att ställa en snabb sidofråga utan att avbryta pågående arbete',
  '(The model tried to call {{tool}} instead of answering directly. Try rephrasing or ask in the main conversation.)':
    '(Modellen försökte anropa {{tool}} i stället för att svara direkt. Försök omformulera frågan eller ställ den i huvudkonversationen.)',
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]':
    'Användning: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]',
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.':
    'Det finns inget aktivt hook-system att läsa in på nytt. Ändringar i hook-inställningar träder i kraft när du startar om sessionen.',
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.':
    'Reglaget för alla hooks har sparats, men dess värde läses in när en session initieras; starta om sessionen för att tillämpa det.',
  'Settings could not be read; the previous hooks are still active.':
    'Inställningarna kunde inte läsas; de tidigare hooksen är fortfarande aktiva.',
  'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.':
    'Systeminställningarna kunde inte läsas ({{paths}}); hooks från dem är oförändrade och övriga hook-ändringar tillämpades.',
  'Settings written to {{scope}} could not be reloaded.':
    'Inställningar som skrevs till {{scope}} kunde inte läsas in på nytt.',
  'Workspace settings are not active here; use --scope user.':
    'Arbetsyteinställningar är inte aktiva här; använd --scope user.',
  'No {{event}} hooks are configured in {{scope}} settings.':
    'Inga {{event}}-hooks är konfigurerade i inställningarna för {{scope}}.',
  'The {{event}} definition no longer exists.':
    'Definitionen för {{event}} finns inte längre.',
  'Already disabled in user settings: {{key}}.':
    'Redan inaktiverad i användarinställningarna: {{key}}.',
  'All {{count}} broken hook(s) are already disabled in user settings.':
    'Samtliga trasiga hooks ({{count}}) är redan inaktiverade i användarinställningarna.',
  'No matching entry for {{key}} was found in hooks.disabled.':
    'Ingen matchande post för {{key}} hittades i hooks.disabled.',
  'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.':
    'Behöll namnposten {{name}} i hooks.disabled: en annan hook använder den fortfarande.',
  'The same hook is still defined in system settings and keeps running; that file is administrator-owned.':
    'Samma hook är fortfarande definierad i systeminställningarna och fortsätter köra; den filen ägs av administratören.',
  'Remove: /hooks remove {{target}}': 'Ta bort: /hooks remove {{target}}',
  'Per-hook switches persist settings; they do not guarantee an immediate live-session change.':
    'Reglage per hook sparar inställningarna, men garanterar ingen omedelbar ändring i pågående session.',
  'A target is required.': 'Ett mål krävs.',
  'System hooks live in an administrator-owned settings file and cannot be removed here.':
    'System-hooks ligger i en administratörsägd inställningsfil och kan inte tas bort här.',
  'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.':
    'Den fullständiga nyckeln matchar flera hook-definitioner i det här omfånget. Ta bort med ett unikt hook-namn eller redigera settings.json.',
  'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.':
    'Den fullständiga nyckeln matchar olika hook-definitioner mellan omfång. Ange --scope user eller --scope workspace, eller ta bort med ett unikt hook-namn.',
  'Removed {{key}} from {{scope}} settings.':
    'Tog bort {{key}} från inställningarna för {{scope}}.',
  '"{{target}}" matches more than one hook: {{candidates}}':
    '"{{target}}" matchar fler än en hook: {{candidates}}',
  'No hook matches "{{target}}".': 'Ingen hook matchar "{{target}}".',
  'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).':
    'Hook-hälsa: konfigurerade: {{total}}, trasiga: {{broken}}, varningar: {{warning}}.',
  'No hook problems found.': 'Inga hook-problem hittades.',
  'Disable: /hooks disable {{key}}': 'Inaktivera: /hooks disable {{key}}',
  'Disable every broken hook: /hooks disable --broken':
    'Inaktivera alla trasiga hooks: /hooks disable --broken',
  'No broken hooks found.': 'Inga trasiga hooks hittades.',
  'Disabled {{count}} broken hook(s) in user settings.':
    'Inaktiverade trasiga hooks i användarinställningarna: {{count}}.',
  'A target is required, or use --broken or --all.':
    'Ett mål krävs, eller använd --broken eller --all.',
  'Added {{key}} to hooks.disabled in user settings.':
    'Lade till {{key}} i hooks.disabled i användarinställningarna.',
  'disableAllHooks set to false in user settings.':
    'disableAllHooks sattes till false i användarinställningarna.',
  'Another scope overrides disableAllHooks with false.':
    'Ett annat omfång åsidosätter disableAllHooks med false.',
  'disableAllHooks set to true in user settings.':
    'disableAllHooks sattes till true i användarinställningarna.',
  'Another scope still sets disableAllHooks: true.':
    'Ett annat omfång anger fortfarande disableAllHooks: true.',
  'A target is required, or use --all.': 'Ett mål krävs, eller använd --all.',
  'Still disabled by hooks.disabled in: {{scopes}}.':
    'Fortfarande inaktiverad via hooks.disabled i: {{scopes}}.',
  'Failed to update hooks: {{error}}': 'Kunde inte uppdatera hooks: {{error}}',
  'Hook definitions reloaded.': 'Hook-definitioner lästes in på nytt.',
  'Hooks were saved, but reloading failed: {{error}}':
    'Hooks sparades, men omläsningen misslyckades: {{error}}',
  'Session hooks cannot be toggled: they are registered for this session only.':
    'Sessions-hooks kan inte växlas: de är endast registrerade för den här sessionen.',
  'Hook enabled in {{scopes}} settings.':
    'Hook aktiverad i inställningarna för {{scopes}}.',
  'Hook disabled in {{scopes}} settings.':
    'Hook inaktiverad i inställningarna för {{scopes}}.',
  'Changed hooks.disabled in {{scopes}} settings.':
    'Ändrade hooks.disabled i inställningarna för {{scopes}}.',
  'All hooks are disabled by disableAllHooks.':
    'Alla hooks är inaktiverade av disableAllHooks.',
  'Workspace is untrusted: its hooks are listed but do not run.':
    'Arbetsytan är obetrodd: dess hooks listas men körs inte.',
  'All hooks are still disabled by disableAllHooks: true.':
    'Alla hooks är fortfarande inaktiverade av disableAllHooks: true.',
  'Failed to toggle hook: {{error}}': 'Kunde inte växla hook: {{error}}',
  'disabled (hooks.disabled)': 'inaktiverad (hooks.disabled)',
  'disabled (enabled: false)': 'inaktiverad (enabled: false)',
  'Project hook settings are not available in this session.':
    'Projektets hook-inställningar är inte tillgängliga i den här sessionen.',
  'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Den här hooken är inaktiverad av "enabled": false i tilläggsdefinitionen; redigera tilläggets hooks-fil för att aktivera den igen.',
  'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Den här hooken är inaktiverad av "enabled": false i sin definition; redigera settings.json för att aktivera den igen.',
  'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Fortfarande inaktiverad av "enabled": false i tilläggsdefinitionen; redigera tilläggets hooks-fil för att aktivera den igen.',
  'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Fortfarande inaktiverad av "enabled": false i sin definition; redigera settings.json för att aktivera den igen.',
  'Space or d to toggle · Enter to select · Esc to go back':
    'Mellanslag eller d växla · Enter välj · Esc tillbaka',
  'Press Space or d to toggle this hook.':
    'Tryck på Mellanslag eller d för att växla den här hooken.',
  'Space or d to toggle · Esc to go back':
    'Mellanslag eller d växla · Esc tillbaka',
  'To add or modify hooks, edit settings.json directly or ask Qwen Code.':
    'Om du vill lägga till eller ändra hooks kan du redigera settings.json direkt eller be Qwen Code om hjälp.',
  'Memories are advisory context, not enforced rules. Use /permissions for rules that must be enforced.':
    'Minnen är vägledande kontext, inte tvingande regler. Använd /permissions för regler som måste efterlevas.',
  'advisory context only; use /permissions for enforced rules':
    'endast vägledande kontext; använd /permissions för tvingande regler',
};
