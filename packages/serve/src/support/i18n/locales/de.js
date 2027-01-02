/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// German translations for Qwen Code CLI
// Deutsche Übersetzungen für Qwen Code CLI

export default {
  'Reads outside the workspace require manual approval in AUTO mode.':
    'Im Auto-Modus muss das Lesen außerhalb des Arbeitsbereichs manuell genehmigt werden.',
  'Writes outside the workspace require manual approval in AUTO mode.':
    'Im Auto-Modus muss das Schreiben außerhalb des Arbeitsbereichs manuell genehmigt werden.',
  'Commands outside the workspace require manual approval in AUTO mode.':
    'Im Auto-Modus müssen Befehle außerhalb des Arbeitsbereichs manuell genehmigt werden.',
  'Rewriting a commit requires manual approval in AUTO mode.':
    'Im Auto-Modus muss das Umschreiben eines Commits manuell genehmigt werden.',
  'Auto mode previously blocked this exact action. Review it manually.':
    'Der Auto-Modus hat genau diese Aktion bereits blockiert. Bitte manuell prüfen.',
  'Auto mode reached its consecutive denial limit on this action{{detail}}. Review it manually.':
    'Das Limit aufeinanderfolgender Ablehnungen für diese Aktion wurde im Auto-Modus erreicht{{detail}}. Bitte manuell prüfen.',
  'Auto mode reached its session denial limit{{detail}}. Review it manually.':
    'Das Sitzungslimit für Ablehnungen wurde im Auto-Modus erreicht{{detail}}. Bitte manuell prüfen.',
  'Auto mode could not classify consecutive actions. Review this action manually.':
    'Der Auto-Modus konnte mehrere Aktionen in Folge nicht klassifizieren. Bitte diese Aktion manuell prüfen.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.":
    'Der Auto-Modus konnte diese Aktion nicht klassifizieren{{detail}}. Bitte manuell prüfen. Um ohne Klassifikator fortzufahren, empfehlen wir den Wechsel in den Standardmodus.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually.":
    'Der Auto-Modus konnte diese Aktion nicht klassifizieren{{detail}}. Bitte manuell prüfen.',
  'Media upload failed. No video generation request was sent.':
    'Medien-Upload fehlgeschlagen. Es wurde keine Anfrage zur Videogenerierung gesendet.',
  'Video submission timed out.':
    'Zeitüberschreitung beim Senden der Videoanfrage.',
  'Invalid JSON response. Check the Base URL and video protocol.':
    'Ungültige JSON-Antwort. Prüfen Sie die Basis-URL und das Videoprotokoll.',
  'Video service quota or balance exhausted. Check your credits and billing.':
    'Videokontingent oder Guthaben aufgebraucht. Guthaben und Abrechnung prüfen.',
  'Reopen this session to resume tracking.':
    'Zum Fortsetzen der Überwachung Sitzung erneut öffnen.',
  'Reopen this session to resume downloading.':
    'Zum Fortsetzen des Downloads Sitzung erneut öffnen.',
  'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.':
    'Ungültige Antwort zum Videostatus. Basis-URL und Videoprotokoll prüfen, dann Sitzung erneut öffnen.',
  'Video task {{taskId}} completed.': 'Videoaufgabe {{taskId}} abgeschlossen.',
  'Video task {{taskId}} partially completed.':
    'Videoaufgabe {{taskId}} teilweise abgeschlossen.',
  'Video task {{taskId}} failed.': 'Videoaufgabe {{taskId}} fehlgeschlagen.',
  'Browse files with /artifacts.': 'Dateien mit /artifacts anzeigen.',
  'Video file': 'Videodatei',
  'Last frame': 'Letztes Bild',
  'No failed video download to retry.':
    'Keine fehlgeschlagenen Videodownloads zum Wiederholen.',
  'Video download retry started.': 'Videodownload erneut gestartet.',
  'Could not retry the video download.':
    'Videodownload konnte nicht wiederholt werden.',
  'No background tasks.': 'Keine Hintergrundaufgaben.',
  'Background tasks ({{count}} total)':
    'Hintergrundaufgaben (insgesamt {{count}})',
  'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.':
    'Tipp: Bei leerem Eingabefeld mit ↓ die Hintergrundaufgaben unten auswählen und mit Enter Details und Live-Updates anzeigen.',
  videos: 'Videos',
  'text to video': 'Text zu Video',
  'frames to video': 'Einzelbilder zu Video',
  'reference to video': 'Referenz zu Video',
  'video editing': 'Videobearbeitung',
  'video extension': 'Videoverlängerung',
  submitting: 'wird gesendet',
  submission_unknown: 'Sendestatus unbekannt',
  queued: 'in Warteschlange',
  running: 'läuft',
  downloading: 'wird heruntergeladen',
  download_failed: 'Download fehlgeschlagen',
  publishing: 'wird veröffentlicht',
  partial: 'teilweise abgeschlossen',
  completed: 'abgeschlossen',
  failed: 'fehlgeschlagen',
  unavailable: 'nicht verfügbar',
  paused: 'pausiert',
  pending: 'ausstehend',
  saved: 'gespeichert',
  registered: 'registriert',
  '1 task done': '1 Aufgabe erledigt',
  '{{count}} tasks done': '{{count}} Aufgaben erledigt',
  'Video generation failed or was canceled.':
    'Videogenerierung fehlgeschlagen oder abgebrochen.',
  'Remote video task is no longer available.':
    'Die entfernte Videoaufgabe ist nicht mehr verfügbar.',
  'Video saved. Last frame unavailable.':
    'Video gespeichert. Letztes Bild nicht verfügbar.',
  'Last frame saved. Video unavailable.':
    'Letztes Bild gespeichert. Video nicht verfügbar.',
  'Some generated files could not be downloaded.':
    'Einige erzeugte Dateien konnten nicht heruntergeladen werden.',
  'Video task tracking paused. Reopen this session to retry.':
    'Videoüberwachung pausiert. Sitzung für einen neuen Versuch erneut öffnen.',
  'Restore the original video route and credentials to resume.':
    'Zum Fortfahren ursprüngliche Videoverbindung und Zugangsdaten wiederherstellen.',
  'Restore video service authorization to resume.':
    'Zum Fortfahren Videodienst erneut autorisieren.',
  'Status temporarily unavailable. Retrying.':
    'Status vorübergehend nicht verfügbar. Neuer Versuch läuft.',
  'File saved. Reopen this session to retry artifact registration.':
    'Datei gespeichert. Sitzung erneut öffnen, um das Artefakt erneut zu registrieren.',
  'Saved output is missing or has changed.':
    'Gespeicherte Datei fehlt oder wurde geändert.',
  'File saved. Retrying artifact registration.':
    'Datei gespeichert. Registrierung des Artefakts wird wiederholt.',
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.':
    'Übermittlung unbestätigt. Keine Aufgaben-ID vom Anbieter erhalten. Hintergrundüberwachung inaktiv. Erst nach Prüfung beim Anbieter erneut senden.',
  Artifacts: 'Artefakte',
  'Browse files produced across workspace sessions':
    'Erstellte Dateien aus allen Sitzungen des Arbeitsbereichs durchsuchen',
  'Current session': 'Aktuelle Sitzung',
  'Previous sessions': 'Frühere Sitzungen',
  '↑↓ Select · Enter Open · Space Preview · Esc Close':
    '↑↓ Auswählen · Enter Öffnen · Leertaste Vorschau · Esc Schließen',
  '↑↓ Select · Enter Open · Esc Back':
    '↑↓ Auswählen · Enter Öffnen · Esc Zurück',
  'Esc Back': 'Esc Zurück',
  'Loading artifacts…': 'Artefakte werden geladen…',
  'No matching artifacts': 'Keine passenden Artefakte',
  'No artifacts in this workspace': 'Keine Artefakte in diesem Arbeitsbereich',
  'Some sessions could not be read.':
    'Einige Sitzungen konnten nicht gelesen werden.',
  'Artifacts are unavailable in this workspace.':
    'Artefakte sind in diesem Arbeitsbereich nicht verfügbar.',
  'File changed or unavailable. Check the original path and file type.':
    'Datei geändert oder nicht verfügbar. Ursprünglichen Pfad und Dateityp prüfen.',
  'Opening files requires a local desktop.':
    'Zum Öffnen ist ein lokaler Desktop erforderlich.',
  'Could not open this file. Check the path and default application.':
    'Datei konnte nicht geöffnet werden. Pfad und Standardanwendung prüfen.',
  'PNG preview unavailable. Press Esc, then Enter to open locally.':
    'PNG-Vorschau nicht verfügbar. Zum lokalen Öffnen Esc und dann Enter drücken.',
  'toolDisplayName.VideoGen': 'Videogenerierung',
  'toolDisplayName.ImageGen': 'Bildgenerierung',
  'toolDisplayName.DownsampleImage': 'Bild verkleinern',
  'toolDisplayName.DownscaleVideo': 'Video verkleinern',
  'toolDisplayName.DownsampleAudio': 'Audio reduzieren',
  'toolDisplayName.ExtractKeyframes': 'Schlüsselbilder extrahieren',
  'toolDisplayName.ExtractAudio': 'Audio extrahieren',
  'toolDisplayName.ClipVideo': 'Video zuschneiden',
  'toolDisplayName.ClipImage': 'Bild zuschneiden',
  'toolDisplayName.ClipAudio': 'Audio zuschneiden',
  'toolDisplayName.CaptionImage': 'Bild beschreiben',
  'toolDisplayName.CaptionAudio': 'Audio beschreiben',
  'toolDisplayName.OcrImage': 'Text im Bild erkennen (OCR)',
  'toolDisplayName.UnderstandVideoSegments': 'Videoabschnitte auswerten',
  'toolDisplayName.ConvertImage': 'Bild konvertieren',
  'toolDisplayName.TranscribeAudio': 'Audio transkribieren',
  'toolDisplayName.RecallMediaMemory': 'Medienspeicher abrufen',
  '[fixed-only: runs via media policies, not the model]':
    '[nur fest: Ausführung über Medienrichtlinien, nicht durch das Modell]',
  Usage: 'Verbrauch',
  Account: 'Konto',
  'Subscription plan': 'Abonnement',
  'Remaining credits': 'Verbleibendes Guthaben',
  'Credits exhausted': 'Guthaben aufgebraucht',
  'Estimated weekly reset': 'Voraussichtlicher Reset',
  'Weekly reset': 'Wöchentlicher Reset',
  user: 'Benutzer',
  assistant: 'Assistent',
  thinking: 'Überlegung',
  task: 'Aufgabe',
  compaction: 'Komprimierung',
  info: 'Information',
  warning: 'Warnung',
  retry: 'Wiederholung',
  'stop-hook': 'Stopp-Hook',
  'away-recap': 'Abwesenheitszusammenfassung',
  'user-shell': 'Benutzerbefehl',
  advisor: 'Advisor',
  'arena-agent': 'Arena-Agent',
  'arena-session': 'Arena-Sitzung',
  goal: 'Ziel',
  'Protected input': 'Geschützte Eingabe',
  'Focused input. Cursor: {{position}}':
    'Eingabe fokussiert. Cursor: {{position}}',
  'Unfocused input.': 'Eingabe nicht fokussiert.',
  'Focused Prompt: {{value}}': 'Fokussierter Prompt: {{value}}',
  'Prompt: {{value}}': 'Prompt: {{value}}',
  'Focused Input: {{value}}': 'Fokussierte Eingabe: {{value}}',
  'Input: {{value}}': 'Eingabe: {{value}}',
  'Placeholder: {{value}}': 'Platzhalter: {{value}}',
  'Cursor: {{position}}': 'Cursor: {{position}}',
  'Selected {{value}}': 'Ausgewählt {{value}}',
  'Disabled {{value}}': 'Deaktiviert {{value}}',
  'Focused Toggle on: {{value}}': 'Fokussiert, Schalter an: {{value}}',
  'Focused Toggle off: {{value}}': 'Fokussiert, Schalter aus: {{value}}',
  'Toggle on: {{value}}': 'Schalter an: {{value}}',
  'Toggle off: {{value}}': 'Schalter aus: {{value}}',
  'Conversation cleared.': 'Unterhaltung geleert.',
  '{{role}}: {{value}}': '{{role}}: {{value}}',
  'Revision {{value}}': 'Überarbeitung {{value}}',
  Dialog: 'Dialog',
  'Dialog closed. Focus: prompt.': 'Dialog geschlossen. Fokus: Prompt.',
  'Dialog closed.': 'Dialog geschlossen.',
  'Waiting for confirmation': 'Warte auf Bestätigung',
  'Working. Escape to cancel.': 'Wird ausgeführt. Escape zum Abbrechen.',
  'History items {{start}}-{{end}} of {{total}}':
    'Verlaufseinträge {{start}}-{{end}} von {{total}}.',
  'Worktree: {{value}}': 'Worktree: {{value}}',
  'Workflow mode: on': 'Workflow-Modus: ein',
  'Workflow mode: on (unavailable)': 'Workflow-Modus: ein (nicht verfügbar)',
  'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.':
    'Shift+↑/↓ oder BildAuf/BildAb zum Lesen des Verlaufs; Ctrl+Pos1/Ende für ersten/neuesten Eintrag.',
  "You've used up your weekly credits.{{reset}} You can wait or run /upgrade to get more credits.":
    'Das wöchentliche Guthaben ist aufgebraucht.{{reset}} Bitte warten oder mit /upgrade mehr Guthaben erhalten.',
  "You've used up your weekly credits.{{reset}} Please try again after the reset.":
    'Das wöchentliche Guthaben ist aufgebraucht.{{reset}} Bitte nach dem Reset erneut versuchen.',
  "You've used up your credits.{{reset}} Please try again after the reset.":
    'Das Guthaben ist aufgebraucht.{{reset}} Bitte nach dem Reset erneut versuchen.',
  ' Your credits are expected to reset in {{time}}.':
    ' Das Guthaben wird voraussichtlich in {{time}} zurückgesetzt.',
  '{{days}} and {{hours}}': '{{days}} und {{hours}}',
  '1 day': '1 Tag',
  '{{count}} days': '{{count}} Tagen',
  '1 hour': '1 Stunde',
  '{{count}} hours': '{{count}} Stunden',
  Retry: 'Erneut versuchen',
  'Connecting…': 'Verbindung wird hergestellt…',
  'Loading models from provider…': 'Modelle werden vom Anbieter geladen…',
  'Could not list models. Enter model IDs manually.':
    'Modelle konnten nicht aufgelistet werden. Bitte Modell-IDs manuell eingeben.',
  'Recommended models · provider list unavailable, showing built-ins':
    'Empfohlene Modelle · Anbieterliste nicht verfügbar, integrierte Modelle werden angezeigt',
  'Generated UI': 'Generierte UI',
  'Enable bundled Generated UI in supported local sessions. Restart the owning session to apply changes.':
    'Aktiviert die integrierte generierte UI in unterstützten lokalen Sitzungen. Starten Sie die zugehörige Sitzung neu, um Änderungen anzuwenden.',
  'Cannot disable an extension-provided MCP server here.':
    'Ein von einer Erweiterung bereitgestellter MCP-Server kann hier nicht deaktiviert werden.',
  'Cleared authentication for "{{name}}".':
    'Authentifizierung für "{{name}}" gelöscht.',
  'MCP "{{name}}" disabled for all projects.':
    'MCP "{{name}}" für alle Projekte deaktiviert.',
  'Enable extension "{{name}}" to manage this MCP server.':
    'Aktivieren Sie die Erweiterung "{{name}}", um diesen MCP-Server zu verwalten.',
  'Extension-provided MCP servers cannot be favorited.':
    'Von Erweiterungen bereitgestellte MCP-Server können nicht als Favoriten markiert werden.',
  'User level': 'Benutzerebene',
  'Project level': 'Projektebene',

  // ============================================================================
  // Help / UI Components
  // ============================================================================
  // Attachment hints
  '↑ to manage attachments': '↑ Anhänge verwalten',
  '← → select, Delete to remove, ↓ to exit':
    '← → auswählen, Entf zum Entfernen, ↓ zum Verlassen',
  'Attachments: ': 'Anhänge: ',
  'Basics:': 'Grundlagen:',
  'Add context': 'Kontext hinzufügen',
  'Use {{symbol}} to specify files for context (e.g., {{example}}) to target specific files or folders.':
    'Mit {{symbol}} Dateien als Kontext angeben (z. B. {{example}}), um bestimmte Dateien oder Ordner auszuwählen.',
  '@': '@',
  '@src/myFile.ts': '@src/myFile.ts',
  'Shell mode': 'Shell-Modus',
  'YOLO mode': 'YOLO-Modus',
  'Auto mode': 'Auto-Modus',
  'auto_mode.entry_notice':
    'Auto-Modus aktiviert.\n   Ein LLM-Klassifikator bewertet jeden Tool-Aufruf — sichere Aktionen werden automatisch genehmigt,\n   riskante werden blockiert. Beenden: Shift+Tab oder /approval-mode default.',
  'plan mode': 'Plan-Modus',
  'auto-accept edits': 'Änderungen automatisch akzeptieren',
  'Accepting edits': 'Änderungen werden akzeptiert',
  '(shift + tab to cycle)': '(Shift + Tab zum Wechseln)',
  '(tab to cycle)': '(Tab zum Wechseln)',
  'Execute shell commands via {{symbol}} (e.g., {{example1}}) or use natural language (e.g., {{example2}}).':
    'Shell-Befehle über {{symbol}} ausführen (z. B. {{example1}}) oder natürliche Sprache verwenden (z. B. {{example2}}).',
  '!': '!',
  '!npm run start': '!npm run start',
  'start server': 'Server starten',
  'Commands:': 'Befehle:',
  'shell command': 'Shell-Befehl',
  'Model Context Protocol command (from external servers)':
    'Model-Context-Protocol-Befehl (von externen Servern)',
  'Keyboard Shortcuts:': 'Tastenkürzel:',
  'Jump through words in the input': 'Wortweise durch die Eingabe springen',
  'Close dialogs, cancel requests, or quit application':
    'Dialoge schließen, Anfragen abbrechen oder Anwendung beenden',
  'New line': 'Neue Zeile',
  'New line (Alt+Enter works for certain linux distros)':
    'Neue Zeile (Alt+Enter funktioniert bei bestimmten Linux-Distributionen)',
  'Clear the screen': 'Bildschirm löschen',
  'Open input in external editor': 'Eingabe in externem Editor öffnen',
  'Send message': 'Nachricht senden',
  'Initializing...': 'Wird initialisiert...',
  'Connecting to MCP servers... ({{connected}}/{{total}})':
    'Verbindung zu MCP-Servern wird hergestellt... ({{connected}}/{{total}})',
  'Type your message or @path/to/file':
    'Nachricht eingeben oder @Pfad/zur/Datei',
  "Press 'i' for INSERT mode and 'Esc' for NORMAL mode.":
    "'i' für den INSERT-Modus und 'Esc' für den NORMAL-Modus drücken.",
  'Cancel operation / Clear input (double press)':
    'Vorgang abbrechen / Eingabe löschen (doppelt drücken)',
  'Cycle approval modes': 'Genehmigungsmodi durchschalten',
  'Cycle through your prompt history': 'Eingabeverlauf durchblättern',
  'For a full list of shortcuts, see {{docPath}}':
    'Eine vollständige Liste der Tastenkürzel finden Sie unter {{docPath}}',
  'docs/keyboard-shortcuts.md': 'docs/keyboard-shortcuts.md',
  'for help on Qwen Code': 'für Hilfe zu Qwen Code',
  'show version info': 'Versionsinformationen anzeigen',
  'show paths for current session files and logs':
    'Pfade der aktuellen Sitzungsdateien und Protokolle anzeigen',
  'submit a bug report': 'Fehlerbericht einreichen',
  Status: 'Status',

  // ============================================================================
  // System Information Fields
  // ============================================================================
  'Qwen Code': 'Qwen Code',
  Runtime: 'Runtime',
  OS: 'Betriebssystem',
  Auth: 'Authentifizierung',
  Model: 'Modell',
  'Fast Model': 'Schnelles Modell',
  Sandbox: 'Sandbox',
  'Session ID': 'Sitzungs-ID',
  'Base URL': 'Base URL',
  Proxy: 'Proxy',
  'Memory Usage': 'Speichernutzung',
  'IDE Client': 'IDE-Client',

  // ============================================================================
  // Commands - General
  // ============================================================================
  'Analyzes the project and creates a tailored QWEN.md file.':
    'Analysiert das Projekt und erstellt eine maßgeschneiderte QWEN.md-Datei.',
  'List available Qwen Code tools. Usage: /tools [desc]':
    'Verfügbare Tools in Qwen Code auflisten. Verwendung: /tools [desc]',
  'Open the skills panel (browse, search, toggle, pick).':
    'Skills-Panel öffnen (durchsuchen, suchen, ein/aus, auswählen).',
  'Move this session to a new working directory':
    'Diese Sitzung in ein neues Arbeitsverzeichnis verschieben',
  'Wait for background agents to finish or stop them in /tasks before changing directories.':
    'Warten Sie, bis die Hintergrund-Agenten fertig sind, oder stoppen Sie sie unter /tasks, bevor Sie das Verzeichnis wechseln.',
  'Manage Skills': 'Skills verwalten',
  'Skills configuration saved.': 'Skills-Konfiguration gespeichert.',
  'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.':
    'Skills-Konfiguration gespeichert, aber Aktualisierung fehlgeschlagen: {{error}}. Bitte neu starten, um den neuen Zustand zu übernehmen.',
  'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.':
    'Der Arbeitsbereich ist nicht vertrauenswürdig; Arbeitsbereichseinstellungen werden in der zusammengeführten Konfiguration ignoriert. Führen Sie zuerst /trust aus, um Änderungen an Skills hier zu speichern, oder bearbeiten Sie ~/.qwen/settings.json direkt, um Skills auf Benutzerebene zu verwalten.',
  'SkillManager not available.': 'SkillManager nicht verfügbar.',
  'Loading skills…': 'Skills werden geladen…',
  'Failed to load skills: {{error}}':
    'Skills konnten nicht geladen werden: {{error}}',
  'Failed to save skills configuration: {{error}}':
    'Speichern der Skill-Konfiguration fehlgeschlagen: {{error}}',
  'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.':
    'Alle verfügbaren Skills sind deaktiviert. Bearbeiten Sie ~/.qwen/settings.json oder .qwen/settings.json (skills.disabled), um sie wieder zu aktivieren.',
  'Press esc to close.': 'Esc drücken, um zu schließen.',
  '{{count}} skills · ': '{{count}} Skills · ',
  '{{matched}} / {{total}} skills · ': '{{matched}} / {{total}} Skills · ',
  'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope':
    'Leertaste umschalten · Enter auswählen (in Eingabe) · Esc speichern & beenden · Arbeitsbereich',
  'Search:': 'Suche:',
  'type to filter…': 'Tippen zum Filtern…',
  'No skills are currently available.': 'Derzeit sind keine Skills verfügbar.',
  'No skills match the search.': 'Keine Skills passen zur Suche.',
  'Locked by settings entries you cannot toggle here:':
    'Gesperrt durch Einstellungseinträge, die hier nicht umgeschaltet werden können:',
  '{{count}} locked not shown': '{{count}} gesperrte Skills nicht angezeigt',
  'higher scope': 'höhere Ebene',
  '  {{name}} {{description}}  [locked: {{scope}}]':
    '  {{name}} {{description}}  [gesperrt: {{scope}}]',
  '↑/↓ navigate · backspace edits search':
    '↑/↓ navigieren · Rücktaste bearbeitet Suche',
  Bundled: 'Mitgeliefert',
  'Available Qwen Code CLI tools:': 'Verfügbare Tools der Qwen Code CLI:',
  'No tools available': 'Keine Tools verfügbar',
  'View or change the approval mode for tool usage':
    'Genehmigungsmodus für Tool-Nutzung anzeigen oder ändern',
  'View or change the language setting':
    'Spracheinstellung anzeigen oder ändern',
  'List background tasks (text dump — interactive dialog opens via the footer pill)':
    'Hintergrundaufgaben auflisten (Textausgabe; der interaktive Dialog lässt sich über die Schaltfläche in der Fußzeile öffnen)',
  'Delete a previous session': 'Eine frühere Sitzung löschen',
  'Run installation and environment diagnostics':
    'Installations- und Umgebungsdiagnosen ausführen',
  'Browse dynamic model catalogs and choose which models stay enabled locally':
    'Dynamische Modellkataloge durchsuchen und auswählen, welche Modelle lokal aktiviert bleiben',
  'Generate a one-line session recap now':
    'Jetzt eine einzeilige Sitzungszusammenfassung erstellen',
  'Rename the current conversation. --auto lets the fast model pick a title.':
    'Die aktuelle Unterhaltung umbenennen. Mit --auto wählt das schnelle Modell einen Titel.',
  'Rewind conversation to a previous turn':
    'Die Unterhaltung auf einen früheren Gesprächsschritt zurücksetzen',
  'Rewind Conversation': 'Unterhaltung zurückspulen',
  'No user turns to rewind to.': 'Keine Runden zum Zurückspulen vorhanden.',
  'Rewind to: ': 'Zurückspulen zu: ',
  'Restore code and conversation': 'Code und Unterhaltung wiederherstellen',
  'Restore conversation only': 'Nur Unterhaltung wiederherstellen',
  'Restore code only': 'Nur Code wiederherstellen',
  'Never mind': 'Egal',
  'Computing file changes...': 'Dateiänderungen werden berechnet...',
  'Restoring...': 'Wird wiederhergestellt...',
  'Restored {{count}} file(s).': '{{count}} Datei(en) wiederhergestellt.',
  'Failed to restore files: {{error}}':
    'Fehler beim Wiederherstellen der Dateien: {{error}}',
  'Rewind failed: {{error}}': 'Zurückspulen fehlgeschlagen: {{error}}',
  'Cannot rewind conversation: no active model client.':
    'Unterhaltung kann nicht zurückgespult werden: kein aktiver Modell-Client.',
  'Code restored, but conversation could not be rewound (no active client).':
    'Code wiederhergestellt, aber Unterhaltung konnte nicht zurückgespult werden (kein aktiver Client).',
  'Conversation rewound. Edit your prompt and press Enter to continue.':
    'Unterhaltung zurückgespult. Bearbeiten Sie Ihren Prompt und drücken Sie Enter, um fortzufahren.',
  'Rewinding does not affect files edited manually or via shell commands.':
    'Das Zurückspulen wirkt sich nicht auf Dateien aus, die manuell oder per Shell-Befehl geändert wurden.',
  'Cannot rewind to a turn that was compressed. Try a more recent turn.':
    'Zu einem komprimierten Turn kann nicht zurückgespult werden. Bitte einen aktuelleren Turn versuchen.',
  'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.':
    'Die Unterhaltung kann nicht zu diesem Turn zurückgespult werden: Er passt nicht mehr zum Modellverlauf (z. B. nach einem erneuten Versuch). Bitte einen aktuelleren Turn versuchen.',
  '{{count}} file changed': '{{count}} Datei geändert',
  '{{count}} files changed': '{{count}} Dateien geändert',
  '…and {{hidden}} more (showing first {{shown}})':
    '…und {{hidden}} weitere (die ersten {{shown}} werden angezeigt)',
  '(binary)': '(binär)',
  '(binary, new)': '(binär, neu)',
  '(new)': '(neu)',
  '(new, partial)': '(neu, unvollständig)',
  '(deleted)': '(gelöscht)',
  '(binary, deleted)': '(binär, gelöscht)',
  'Cannot safely restore {{files}}. The files changed or their history is incomplete.':
    '{{files}} kann nicht sicher wiederhergestellt werden. Die Dateien wurden geändert oder ihr Verlauf ist unvollständig.',
  'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).':
    'Datei-Wiederherstellung ist für diesen Turn nicht verfügbar (keine erfassten Dateiänderungen, oder dieser Turn liegt vor der aktuellen Sitzung).',
  '(+{{insertions}} -{{deletions}} in {{count}} file)':
    '(+{{insertions}} -{{deletions}} in {{count}} Datei)',
  '(+{{insertions}} -{{deletions}} in {{count}} files)':
    '(+{{insertions}} -{{deletions}} in {{count}} Dateien)',
  'Failed to restore {{count}} file(s): {{files}}':
    '{{count}} Datei(en) konnten nicht wiederhergestellt werden: {{files}}',
  'Cannot restore files: this turn was created before file checkpointing was enabled.':
    'Dateien können nicht wiederhergestellt werden: Dieser Turn wurde erstellt, bevor Datei-Checkpointing aktiviert war.',
  'No files needed to be restored.':
    'Es mussten keine Dateien wiederhergestellt werden.',
  '↑↓ to navigate · Enter to select · Esc to go back':
    '↑↓ navigieren · Enter auswählen · Esc zurück',
  '↑↓ to navigate · Enter to select · Esc to cancel':
    '↑↓ navigieren · Enter auswählen · Esc abbrechen',
  'Enter/Y to confirm · Esc/N to go back': 'Enter/Y bestätigen · Esc/N zurück',
  'change the theme': 'Design ändern',
  'Select Theme': 'Design auswählen',
  Preview: 'Vorschau',
  '(Use Enter to select, Tab to configure scope)':
    '(Enter zum Auswählen, Tab zum Konfigurieren des Bereichs)',
  '(Use Enter to apply scope, Tab to go back)':
    '(Enter zum Anwenden des Bereichs, Tab zum Zurückgehen)',
  'Theme configuration unavailable due to NO_COLOR env variable.':
    'Design-Konfiguration aufgrund der NO_COLOR-Umgebungsvariable nicht verfügbar.',
  'Theme "{{themeName}}" not found.': 'Design "{{themeName}}" nicht gefunden.',
  'Theme "{{themeName}}" not found in selected scope.':
    'Design "{{themeName}}" im ausgewählten Bereich nicht gefunden.',
  'Clear conversation history and free up context':
    'Gesprächsverlauf löschen und Kontext freigeben',
  'Compresses the context by replacing it with a summary.':
    'Komprimiert den Kontext durch Ersetzen mit einer Zusammenfassung.',
  'Fast context compression without AI. Strips old tool outputs and thinking parts.':
    'Schnelle Kontextkomprimierung ohne KI. Entfernt alte Tool-Ausgaben und Überlegungen.',
  'open full Qwen Code documentation in your browser':
    'Vollständige Dokumentation von Qwen Code im Browser öffnen',
  'Configuration not available.': 'Konfiguration nicht verfügbar.',
  'Connect an LLM provider': 'LLM-Anbieter verbinden',
  'Copy to clipboard: reply, code (by lang), LaTeX, or Mermaid. N = Nth-latest message, index = block number':
    'In die Zwischenablage kopieren: Antwort, Code (nach Sprache), LaTeX oder Mermaid. N = N-letzte Nachricht, index = Blocknummer',
  'Show working-tree change stats versus HEAD':
    'Änderungsstatistik des Arbeitsverzeichnisses gegenüber HEAD anzeigen',
  'Could not determine current working directory.':
    'Aktuelles Arbeitsverzeichnis konnte nicht ermittelt werden.',
  'Failed to compute git diff stats':
    'Git-Diff-Statistik konnte nicht berechnet werden',
  'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.':
    'Kein Diff verfügbar. Entweder ist dies kein Git-Repository, HEAD fehlt oder es läuft gerade ein Merge/Rebase/Cherry-Pick/Revert.',
  'Clean working tree — no changes against HEAD.':
    'Arbeitsverzeichnis sauber, keine Änderungen gegenüber HEAD.',
  '{{count}} file changed, +{{added}} / -{{removed}}':
    '{{count}} Datei geändert, +{{added}} / -{{removed}}',
  '{{count}} files changed, +{{added}} / -{{removed}}':
    '{{count}} Dateien geändert, +{{added}} / -{{removed}}',

  // ============================================================================
  // Commands - Agents
  // ============================================================================
  'Manage subagents for specialized task delegation.':
    'Subagenten für spezialisierte Aufgabendelegation verwalten.',
  'Manage existing subagents (view, edit, delete).':
    'Bestehende Subagenten verwalten (anzeigen, bearbeiten, löschen).',
  'Create a new subagent with guided setup.':
    'Neuen Subagenten mit geführter Einrichtung erstellen.',
  'Create a reusable skill from a knowledge source (file, URL, conversation, or text).':
    'Einen wiederverwendbaren Skill aus einer Wissensquelle erstellen (Datei, URL, Unterhaltung oder Text).',
  'The current model or provider does not support native video input for /learn. Switch to a video-capable model on an OpenAI-compatible provider and try again.':
    'Das aktuelle Modell oder der aktuelle Anbieter unterstützt keine native Videoeingabe für /learn. Wechseln Sie zu einem videofähigen Modell bei einem OpenAI-kompatiblen Anbieter und versuchen Sie es erneut.',
  'YouTube page URLs cannot be sent as native video input. Download the video into your workspace and pass the local video file path to /learn.':
    'URLs von YouTube-Seiten können nicht als native Videoeingabe gesendet werden. Laden Sie das Video in Ihren Arbeitsbereich herunter und übergeben Sie den lokalen Pfad der Videodatei an /learn.',
  'The local video could not be attached for /learn.':
    'Das lokale Video konnte nicht für /learn angehängt werden.',

  // ============================================================================
  // Agents - Management Dialog
  // ============================================================================
  Agents: 'Agenten',
  'Choose Action': 'Aktion wählen',
  'Edit {{name}}': '{{name}} bearbeiten',
  'Edit Tools: {{name}}': 'Tools bearbeiten: {{name}}',
  'Edit Color: {{name}}': 'Farbe bearbeiten: {{name}}',
  'Delete {{name}}': '{{name}} löschen',
  'Unknown Step': 'Unbekannter Schritt',
  'Esc to close': 'Esc zum Schließen',
  Transcript: 'Transkript',
  'Read {{count}} file': '{{count}} Datei gelesen',
  'Read {{count}} files': '{{count}} Dateien gelesen',
  'Reading {{count}} file': '{{count}} Datei wird gelesen',
  'Reading {{count}} files': '{{count}} Dateien werden gelesen',
  'Edited {{count}} file': '{{count}} Datei bearbeitet',
  'Edited {{count}} files': '{{count}} Dateien bearbeitet',
  'Editing {{count}} file': '{{count}} Datei wird bearbeitet',
  'Editing {{count}} files': '{{count}} Dateien werden bearbeitet',
  'Wrote {{count}} file': '{{count}} Datei geschrieben',
  'Wrote {{count}} files': '{{count}} Dateien geschrieben',
  'Writing {{count}} file': '{{count}} Datei wird geschrieben',
  'Writing {{count}} files': '{{count}} Dateien werden geschrieben',
  'Searched {{count}} pattern': 'Nach {{count}} Muster gesucht',
  'Searched {{count}} patterns': 'Nach {{count}} Mustern gesucht',
  'Searching {{count}} pattern': 'Suche nach {{count}} Muster läuft',
  'Searching {{count}} patterns': 'Suche nach {{count}} Mustern läuft',
  'Listed {{count}} directory': '{{count}} Verzeichnis aufgelistet',
  'Listed {{count}} directories': '{{count}} Verzeichnisse aufgelistet',
  'Listing {{count}} directory': '{{count}} Verzeichnis wird aufgelistet',
  'Listing {{count}} directories': '{{count}} Verzeichnisse werden aufgelistet',
  'Ran {{count}} command': '{{count}} Befehl ausgeführt',
  'Ran {{count}} commands': '{{count}} Befehle ausgeführt',
  'Running {{count}} command': '{{count}} Befehl wird ausgeführt',
  'Running {{count}} commands': '{{count}} Befehle werden ausgeführt',
  'Ran {{count}} agent': '{{count}} Agent ausgeführt',
  'Ran {{count}} agents': '{{count}} Agenten ausgeführt',
  'Running {{count}} agent': '{{count}} Agent wird ausgeführt',
  'Running {{count}} agents': '{{count}} Agenten werden ausgeführt',
  'Used {{count}} tool': '{{count}} Tool verwendet',
  'Used {{count}} tools': '{{count}} Tools verwendet',
  'Using {{count}} tool': '{{count}} Tool wird verwendet',
  'Using {{count}} tools': '{{count}} Tools werden verwendet',
  'Enter to select, ↑↓ to navigate, Esc to close':
    'Enter zum Auswählen, ↑↓ zum Navigieren, Esc zum Schließen',
  'Esc to go back': 'Esc zum Zurückgehen',
  'Enter to confirm, Esc to cancel': 'Enter zum Bestätigen, Esc zum Abbrechen',
  'Enter to select, ↑↓ to navigate, Esc to go back':
    'Enter zum Auswählen, ↑↓ zum Navigieren, Esc zum Zurückgehen',
  'Enter to submit, Esc to go back': 'Enter zum Absenden, Esc zum Zurückgehen',
  'Invalid step: {{step}}': 'Ungültiger Schritt: {{step}}',
  'No subagents found.': 'Keine Subagenten gefunden.',
  "Use '/agents create' to create your first subagent.":
    "Verwenden Sie '/agents create', um Ihren ersten Subagenten zu erstellen.",
  '(built-in)': '(integriert)',
  '(overridden by project level agent)': '(überschrieben durch Projektagent)',
  'Project Level ({{path}})': 'Projektebene ({{path}})',
  'User Level ({{path}})': 'Benutzerebene ({{path}})',
  'Built-in Agents': 'Integrierte Agenten',
  'Extension Agents': 'Erweiterungs-Agenten',
  'Using: {{count}} agents': 'Verwendet: {{count}} Agenten',
  'View Agent': 'Agent anzeigen',
  'Edit Agent': 'Agent bearbeiten',
  'Delete Agent': 'Agent löschen',
  Back: 'Zurück',
  'No agent selected': 'Kein Agent ausgewählt',
  'File Path: ': 'Dateipfad: ',
  'Tools: ': 'Tools: ',
  'Color: ': 'Farbe: ',
  'Description:': 'Beschreibung:',
  'System Prompt:': 'System-Prompt:',
  'Open in editor': 'Im Editor öffnen',
  'Edit tools': 'Tools bearbeiten',
  'Edit color': 'Farbe bearbeiten',
  '✗ Error:': '✗ Fehler:',
  'Are you sure you want to delete agent "{{name}}"?':
    'Sind Sie sicher, dass Sie den Agenten "{{name}}" löschen möchten?',
  // ============================================================================
  // Agents - Creation Wizard
  // ============================================================================
  'Project Level (.qwen/agents/)': 'Projektebene (.qwen/agents/)',
  'User Level (~/.qwen/agents/)': 'Benutzerebene (~/.qwen/agents/)',
  '✓ Subagent Created Successfully!': '✓ Subagent erfolgreich erstellt!',
  'Subagent "{{name}}" has been saved to {{level}} level.':
    'Subagent "{{name}}" wurde auf {{level}}-Ebene gespeichert.',
  'Name: ': 'Name: ',
  'Location: ': 'Speicherort: ',
  '✗ Error saving subagent:': '✗ Fehler beim Speichern des Subagenten:',
  'Warnings:': 'Warnungen:',
  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent':
    'Der Name "{{name}}" existiert bereits auf {{level}}-Ebene. Der bestehende Subagent wird überschrieben',
  'Name "{{name}}" exists at user level - project level will take precedence':
    'Der Name "{{name}}" existiert auf Benutzerebene. Die Projektebene hat Vorrang',
  'Name "{{name}}" exists at project level - existing subagent will take precedence':
    'Der Name "{{name}}" existiert auf Projektebene. Der bestehende Subagent hat Vorrang',
  'Description is over {{length}} characters':
    'Beschreibung ist länger als {{length}} Zeichen',
  'System prompt is over {{length}} characters':
    'System-Prompt ist länger als {{length}} Zeichen',
  // Agents - Creation Wizard Steps
  'Step {{n}}: Choose Location': 'Schritt {{n}}: Speicherort wählen',
  'Step {{n}}: Choose Generation Method':
    'Schritt {{n}}: Generierungsmethode wählen',
  'Generate with Qwen Code (Recommended)':
    'Mit Qwen Code generieren (Empfohlen)',
  'Manual Creation': 'Manuelle Erstellung',
  'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)':
    'Beschreiben Sie, was dieser Subagent tun soll und wann er verwendet werden soll. (Ausführliche Beschreibung für beste Ergebnisse)',
  'e.g., Expert code reviewer that reviews code based on best practices...':
    'z. B. Fachagent für Code-Reviews, der Code anhand von Best Practices prüft...',
  'Generating subagent configuration...':
    'Subagent-Konfiguration wird generiert...',
  'Failed to generate subagent: {{error}}':
    'Fehler beim Generieren des Subagenten: {{error}}',
  'Step {{n}}: Describe Your Subagent': 'Schritt {{n}}: Subagent beschreiben',
  'Step {{n}}: Enter Subagent Name': 'Schritt {{n}}: Subagent-Name eingeben',
  'Step {{n}}: Enter System Prompt': 'Schritt {{n}}: System-Prompt eingeben',
  'Step {{n}}: Enter Description': 'Schritt {{n}}: Beschreibung eingeben',
  // Agents - Tool Selection
  'Step {{n}}: Select Tools': 'Schritt {{n}}: Tools auswählen',
  'All Tools (Default)': 'Alle Tools (Standard)',
  'All Tools': 'Alle Tools',
  'Read-only Tools': 'Nur-Lese-Tools',
  'Read & Edit Tools': 'Lese- und Bearbeitungstools',
  'Read & Edit & Execution Tools': 'Lese-, Bearbeitungs- und Ausführungstools',
  'All tools selected, including MCP tools':
    'Alle Tools ausgewählt, einschließlich MCP-Tools',
  'Selected tools:': 'Ausgewählte Tools:',
  'Read-only tools:': 'Nur-Lese-Tools:',
  'Edit tools:': 'Bearbeitungstools:',
  'Execution tools:': 'Ausführungstools:',
  'Step {{n}}: Choose Background Color':
    'Schritt {{n}}: Hintergrundfarbe wählen',
  'Step {{n}}: Confirm and Save': 'Schritt {{n}}: Bestätigen und Speichern',
  // Agents - Navigation & Instructions
  'Esc to cancel': 'Esc zum Abbrechen',
  'Press Enter to save, e to save and edit, Esc to go back':
    'Enter zum Speichern, e zum Speichern und Bearbeiten, Esc zum Zurückgehen',
  'Press Enter to continue, {{navigation}}Esc to {{action}}':
    'Enter zum Fortfahren, {{navigation}}Esc zum {{action}}',
  cancel: 'Abbrechen',
  'go back': 'Zurückgehen',
  '↑↓ to navigate, ': '↑↓ zum Navigieren, ',
  'Enter a clear, unique name for this subagent.':
    'Geben Sie einen eindeutigen Namen für diesen Subagenten ein.',
  'e.g., Code Reviewer': 'z. B. Code-Reviewer',
  'Name cannot be empty.': 'Name darf nicht leer sein.',
  "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.":
    'Schreiben Sie den System-Prompt, der das Verhalten dieses Subagenten definiert. Ausführlich für beste Ergebnisse.',
  'e.g., You are an expert code reviewer...':
    'z. B. Du bist auf Code-Reviews spezialisiert...',
  'System prompt cannot be empty.': 'System-Prompt darf nicht leer sein.',
  'Describe when and how this subagent should be used.':
    'Beschreiben Sie, wann und wie dieser Subagent verwendet werden soll.',
  'e.g., Reviews code for best practices and potential bugs.':
    'z. B. Überprüft Code auf Best Practices und mögliche Fehler.',
  'Description cannot be empty.': 'Beschreibung darf nicht leer sein.',
  'Failed to launch editor: {{error}}':
    'Fehler beim Starten des Editors: {{error}}',
  'Failed to save and edit subagent: {{error}}':
    'Fehler beim Speichern und Bearbeiten des Subagenten: {{error}}',

  // ============================================================================
  // Commands - General (continued)
  // ============================================================================
  'View and edit Qwen Code settings':
    'Einstellungen von Qwen Code anzeigen und bearbeiten',
  Settings: 'Einstellungen',
  'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.':
    'Um Änderungen zu sehen, muss Qwen Code neu gestartet werden. Drücken Sie r, um jetzt zu beenden und Änderungen anzuwenden.',
  'Tool Mode': 'Tool-Modus',
  'Call tools directly, run each exec in a fresh JavaScript sandbox, or keep JavaScript bindings across exec calls in the main session. Safe and bare modes use direct tools.':
    'Tools direkt aufrufen, jeden exec-Aufruf in einer neuen JavaScript-Sandbox ausführen oder JavaScript-Bindungen in der Hauptsitzung über exec-Aufrufe hinweg beibehalten. Im Sicherheitsmodus und im Bare-Modus werden Tools direkt aufgerufen.',
  Direct: 'Direkt',
  'Code Mode': 'Code-Modus',
  'Persistent REPL': 'Persistente REPL',
  'Mods (Experimental)': 'Mods (experimentell)',
  'Enable experimental Mods from enabled extensions in trusted local terminal, headless and ACP sessions. Restart required.':
    'Experimentelle Mods aus aktivierten Erweiterungen in vertrauenswürdigen lokalen Terminal-, Headless- und ACP-Sitzungen aktivieren. Neustart erforderlich.',
  // ============================================================================
  // Settings Labels
  // ============================================================================
  'Vim Mode': 'Vim-Modus',
  'Attribution: commit': 'Attribution: Commit',
  'Terminal Bell Notification': 'Terminal-Signalton',
  'Enable Usage Statistics': 'Nutzungsstatistiken aktivieren',
  Theme: 'Design',
  'Preferred Editor': 'Bevorzugter Editor',
  'Auto-connect to IDE': 'Automatische Verbindung zur IDE',
  'Debug Keystroke Logging': 'Debug-Protokollierung von Tastatureingaben',
  'Language: UI': 'Sprache: Benutzeroberfläche',
  'Language: Model': 'Sprache: Modell',
  'Language: Display Translation': 'Sprache: Anzeigeübersetzung',
  'Output Format': 'Ausgabeformat',
  'Hide Window Title': 'Fenstertitel ausblenden',
  'Show Status in Title': 'Status im Titel anzeigen',
  'Hide Tips': 'Tipps ausblenden',
  'Show Tool Call Arguments': 'Tool-Aufrufargumente anzeigen',
  'Show Line Numbers in Code': 'Zeilennummern im Code anzeigen',
  'Show Citations': 'Quellenangaben anzeigen',
  'Custom Witty Phrases': 'Eigene witzige Sprüche',
  'Show Welcome Back Dialog': 'Willkommen-zurück-Dialog anzeigen',
  'Enable User Feedback': 'Benutzerfeedback aktivieren',
  'How is Qwen doing this session? (optional)':
    'Wie macht sich Qwen in dieser Sitzung? (optional)',
  Bad: 'Schlecht',
  Fine: 'In Ordnung',
  Good: 'Gut',
  Dismiss: 'Ignorieren',
  'Screen Reader Mode': 'Bildschirmleser-Modus',
  'Max Session Turns': 'Maximale Sitzungsrunden',
  'Skip Next Speaker Check': 'Nächste-Sprecher-Prüfung überspringen',
  'Skip Startup Context': 'Startkontext überspringen',
  'Enable OpenAI Logging': 'OpenAI-Protokollierung aktivieren',
  'OpenAI Logging Directory': 'OpenAI-Protokollierungsverzeichnis',
  Timeout: 'Zeitlimit',
  'Max Retries': 'Maximale Wiederholungen',
  'Load Memory From Include Directories':
    'Speicher aus Include-Verzeichnissen laden',
  'Respect .gitignore': '.gitignore beachten',
  'Respect .qwenignore': '.qwenignore beachten',
  'Enable Recursive File Search': 'Rekursive Dateisuche aktivieren',
  'Interactive Shell (PTY)': 'Interaktive Shell (PTY)',
  'Show Color': 'Farbe anzeigen',
  'Auto Accept': 'Automatisch akzeptieren',
  'Use Ripgrep': 'Ripgrep verwenden',
  'Use Builtin Ripgrep': 'Integriertes Ripgrep verwenden',
  'Tool Output Truncation Threshold': 'Schwellenwert für Tool-Ausgabe-Kürzung',
  'Tool Output Truncation Lines': 'Zeilen für Tool-Ausgabe-Kürzung',
  'Folder Trust': 'Ordnervertrauen',
  'Tool Schema Compliance': 'Tool-Schema-Konformität',
  Unset: 'Nicht festgelegt',
  // Settings enum options
  'Auto (detect from system)': 'Automatisch (vom System erkennen)',
  'Auto (follow user input)': 'Automatisch (Benutzereingabe folgen)',
  'Auto (detect terminal theme)': 'Automatisch (Terminal-Design erkennen)',
  Auto: 'Automatisch',
  Text: 'Text',
  JSON: 'JSON',
  Plan: 'Plan',
  'Ask permissions': 'Berechtigung anfragen',
  'Auto Edit': 'Automatisch bearbeiten',
  YOLO: 'YOLO',
  'toggle vim mode on/off': 'Vim-Modus ein-/ausschalten',
  'Show model-specific usage statistics.':
    'Modellspezifische Nutzungsstatistiken anzeigen.',
  'Show tool-specific usage statistics.':
    'Tool-spezifische Nutzungsstatistiken anzeigen.',
  'Show skill-specific usage statistics.':
    'Skill-spezifische Nutzungsstatistiken anzeigen.',
  'Show daily token usage statistics.':
    'Tägliche Token-Nutzungsstatistiken anzeigen.',
  'Show monthly token usage statistics.':
    'Monatliche Token-Nutzungsstatistiken anzeigen.',
  'Export token usage statistics to CSV or JSON.':
    'Token-Nutzungsstatistiken als CSV oder JSON exportieren.',
  'No usage data.': 'Keine Nutzungsdaten.',
  '{{label}}: {{tokens}} tokens ({{requests}} requests)':
    '{{label}}: {{tokens}} Token ({{requests}} Anfragen)',
  'Daily token usage for {{value}}': 'Tägliche Token-Nutzung für {{value}}',
  'Monthly token usage for {{value}}': 'Monatliche Token-Nutzung für {{value}}',
  'Total: {{tokens}} tokens': 'Gesamt: {{tokens}} Token',
  'Requests: {{requests}}': 'Anfragen: {{requests}}',
  'Breakdown:': 'Aufschlüsselung:',
  'Input: {{tokens}}': 'Eingabe: {{tokens}}',
  'Output: {{tokens}}': 'Ausgabe: {{tokens}}',
  'Cached (included in Input): {{tokens}}':
    'Cache (in Eingabe enthalten): {{tokens}}',
  'Thoughts: {{tokens}}': 'Gedanken: {{tokens}}',
  'By model:': 'Nach Modell:',
  'By auth type:': 'Nach Authentifizierungstyp:',
  'By model/auth type:': 'Nach Modell/Authentifizierungstyp:',
  'By source:': 'Nach Quelle:',
  'Failed to load token usage stats: {{error}}':
    'Token-Nutzungsstatistiken konnten nicht geladen werden: {{error}}',
  'Expected --format csv or --format json.':
    '--format csv oder --format json erwartet.',
  'Expected a file path after --output.':
    'Nach --output wird ein Dateipfad erwartet.',
  'Unexpected argument: {{argument}}': 'Unerwartetes Argument: {{argument}}',
  'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]':
    'Verwendung: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
  'Token usage export path must be within the project working directory.':
    'Der Exportpfad für die Token-Nutzung muss im Arbeitsverzeichnis des Projekts liegen.',
  'Export target does not exist: {{path}}':
    'Exportziel existiert nicht: {{path}}',
  'Cannot resolve export path within the working directory.':
    'Der Exportpfad kann nicht innerhalb des Arbeitsverzeichnisses aufgelöst werden.',
  'Could not create a temporary export file.':
    'Temporäre Exportdatei konnte nicht erstellt werden.',
  'Token usage exported to {{format}}: {{path}}':
    'Token-Nutzung nach {{format}} exportiert: {{path}}',
  'Failed to export token usage stats: {{error}}':
    'Token-Nutzungsstatistiken konnten nicht exportiert werden: {{error}}',
  'Unclosed quote in arguments.':
    'Nicht geschlossenes Anführungszeichen in Argumenten.',
  'Note: generation timing (TTFT/TPS) belongs to generation metrics.':
    'Hinweis: Generierungszeiten (TTFT/TPS) gehören zu den Generierungsmetriken.',
  'exit the cli': 'CLI beenden',
  'Manage workspace directories': 'Arbeitsbereichsverzeichnisse verwalten',
  'Add directories to the workspace. Use comma to separate multiple paths':
    'Verzeichnisse zum Arbeitsbereich hinzufügen. Komma zum Trennen mehrerer Pfade verwenden',
  'Show all directories in the workspace':
    'Alle Verzeichnisse im Arbeitsbereich anzeigen',
  'set external editor preference': 'Externen Editor festlegen',
  'Select Editor': 'Editor auswählen',
  'Editor Preference': 'Editor-Einstellung',
  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.':
    'Diese Editoren werden derzeit unterstützt. Bitte beachten Sie, dass einige Editoren nicht im Sandbox-Modus verwendet werden können.',
  'Your preferred editor is:': 'Ihr bevorzugter Editor ist:',
  'Manage extensions': 'Erweiterungen verwalten',
  'Manage installed extensions': 'Installierte Erweiterungen verwalten',
  'Disable an extension': 'Erweiterung deaktivieren',
  'Enable an extension': 'Erweiterung aktivieren',
  'Install an extension from a git repo or local path':
    'Erweiterung aus Git-Repository oder lokalem Pfad installieren',
  'Uninstall an extension': 'Erweiterung deinstallieren',
  'No extensions installed.': 'Keine Erweiterungen installiert.',
  'Extension "{{name}}" not found.': 'Erweiterung "{{name}}" nicht gefunden.',
  'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).':
    'Der Bereich, in dem die Erweiterung installiert werden soll: "user" (global, Standard) oder "project" (nur aktueller Arbeitsbereich).',
  'Extension "{{name}}" installed successfully and enabled for the current workspace.':
    'Erweiterung "{{name}}" erfolgreich installiert und für den aktuellen Arbeitsbereich aktiviert.',
  'Marketplace "{{name}}" not found.': 'Marketplace "{{name}}" nicht gefunden.',
  'No marketplace sources added yet.':
    'Noch keine Marketplace-Quellen hinzugefügt.',
  'No marketplaces added yet.': 'Noch keine Marketplaces hinzugefügt.',
  'Adds a marketplace source (Claude format).':
    'Fügt eine Marketplace-Quelle hinzu (Claude-Format).',
  'The marketplace source to add: owner/repo (GitHub), a git or https URL, or a local path.':
    'Die hinzuzufügende Marketplace-Quelle: owner/repo (GitHub), eine Git- oder https-URL oder ein lokaler Pfad.',
  'Removes a marketplace source.': 'Entfernt eine Marketplace-Quelle.',
  'The name of the marketplace to remove.':
    'Der Name des zu entfernenden Marketplace.',
  'Lists configured marketplace sources.':
    'Listet konfigurierte Marketplace-Quellen auf.',
  'Re-fetches a marketplace source and its plugin listing.':
    'Ruft eine Marketplace-Quelle und ihre Plugin-Liste erneut ab.',
  'The name of the marketplace to update.':
    'Der Name des zu aktualisierenden Marketplace.',
  'Manage marketplace sources for discovering extensions.':
    'Marketplace-Quellen zum Entdecken von Erweiterungen verwalten.',
  'You need at least one command before continuing.':
    'Zum Fortfahren ist mindestens ein Befehl erforderlich.',
  'No extensions to update.': 'Keine Erweiterungen zum Aktualisieren.',
  'Usage: /extensions install <source>':
    'Verwendung: /extensions install <Quelle>',
  'Installing extension from "{{source}}"...':
    'Erweiterung wird aus "{{source}}" installiert...',
  'Extension "{{name}}" installed successfully.':
    'Erweiterung "{{name}}" erfolgreich installiert.',
  'Failed to install extension from "{{source}}": {{error}}':
    'Fehler beim Installieren der Erweiterung aus "{{source}}": {{error}}',
  'Do you want to continue? [Y/n]: ': 'Möchten Sie fortfahren? [Y/n]: ',
  'Do you want to continue?': 'Möchten Sie fortfahren?',
  'Installing extension "{{name}}".':
    'Erweiterung "{{name}}" wird installiert.',
  '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**':
    '**Erweiterungen können unerwartetes Verhalten verursachen. Stellen Sie sicher, dass Sie die Quelle der Erweiterung geprüft haben und den Personen dahinter vertrauen.**',
  'This extension will run the following MCP servers:':
    'Diese Erweiterung wird folgende MCP-Server ausführen:',
  local: 'lokal',
  'This extension will add the following commands: {{commands}}.':
    'Diese Erweiterung wird folgende Befehle hinzufügen: {{commands}}.',
  'This extension will append info to your QWEN.md context using {{fileName}}':
    'Diese Erweiterung fügt Ihrem QWEN.md-Kontext mit {{fileName}} Informationen hinzu',
  'This extension will install the following skills:':
    'Diese Erweiterung wird folgende Skills installieren:',
  'This extension will install the following subagents:':
    'Diese Erweiterung wird folgende Subagenten installieren:',
  'This extension will install the following workflows (JavaScript scripts that can start subagents):':
    'Diese Erweiterung wird folgende Workflows installieren (JavaScript-Skripte, die Subagenten starten können):',
  'These workflow scripts changed since the installed version: {{names}}.':
    'Diese Workflow-Skripte wurden seit der installierten Version geändert: {{names}}.',
  'Installation cancelled for "{{name}}".':
    'Installation von "{{name}}" abgebrochen.',
  'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.':
    'Sie installieren eine Erweiterung von {{originSource}}. Einige Funktionen funktionieren möglicherweise nicht perfekt mit Qwen Code.',
  '--ref and --auto-update are not applicable for marketplace extensions.':
    '--ref und --auto-update sind nicht anwendbar für Marketplace-Erweiterungen.',
  'Extension "{{name}}" installed successfully and enabled.':
    'Erweiterung "{{name}}" erfolgreich installiert und aktiviert.',
  'The github URL, local path, or marketplace source (marketplace-url:plugin-name) of the extension to install.':
    'Die GitHub-URL, der lokale Pfad oder die Marketplace-Quelle (marketplace-url:plugin-name) der zu installierenden Erweiterung.',
  'The git ref to install from.': 'Die Git-Referenz für die Installation.',
  '--registry is only applicable for npm extensions.':
    '--registry ist nur für npm-Erweiterungen anwendbar.',
  'Custom npm registry URL (only for npm extensions).':
    'Benutzerdefinierte npm-Registry-URL (nur für npm-Erweiterungen).',
  '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).':
    '--ref ist für npm-Erweiterungen nicht anwendbar. Verwenden Sie stattdessen das Suffix @version (z. B. @scope/package@1.2.0).',
  'Installs an extension from a git repository URL, local path, scoped npm package (@scope/name), or claude marketplace (marketplace-url:plugin-name).':
    'Installiert eine Erweiterung aus einer Git-Repository-URL, einem lokalen Pfad, einem npm-Paket mit Scope (@scope/name) oder einem Claude-Marketplace (marketplace-url:plugin-name).',
  Description: 'Beschreibung',
  'Delete Session': 'Sitzung löschen',
  'Enable auto-update for this extension.':
    'Automatisches Update für diese Erweiterung aktivieren.',
  'Enable pre-release versions for this extension.':
    'Pre-Release-Versionen für diese Erweiterung aktivieren.',
  'Acknowledge the security risks of installing an extension and skip the confirmation prompt.':
    'Sicherheitsrisiken der Erweiterungsinstallation bestätigen und Bestätigungsaufforderung überspringen.',
  'The source argument must be provided.':
    'Das Quellargument muss angegeben werden.',
  'Extension "{{name}}" successfully uninstalled.':
    'Erweiterung "{{name}}" erfolgreich deinstalliert.',
  'Uninstalls an extension.': 'Deinstalliert eine Erweiterung.',
  'The name or source path of the extension to uninstall.':
    'Der Name oder Quellpfad der zu deinstallierenden Erweiterung.',
  'Please include the name of the extension to uninstall as a positional argument.':
    'Bitte geben Sie den Namen der zu deinstallierenden Erweiterung als Positionsargument an.',
  'Enables an extension.': 'Aktiviert eine Erweiterung.',
  'The name of the extension to enable.':
    'Der Name der zu aktivierenden Erweiterung.',
  'The scope to enable the extension in. If not set, will be enabled in all scopes.':
    'Der Bereich, in dem die Erweiterung aktiviert werden soll. Wenn nicht gesetzt, wird sie in allen Bereichen aktiviert.',
  'Extension "{{name}}" successfully enabled for scope "{{scope}}".':
    'Erweiterung "{{name}}" erfolgreich für Bereich "{{scope}}" aktiviert.',
  'Extension "{{name}}" successfully enabled in all scopes.':
    'Erweiterung "{{name}}" erfolgreich in allen Bereichen aktiviert.',
  'Invalid scope: {{scope}}. Please use one of {{scopes}}.':
    'Ungültiger Bereich: {{scope}}. Bitte verwenden Sie einen von {{scopes}}.',
  'Disables an extension.': 'Deaktiviert eine Erweiterung.',
  'The name of the extension to disable.':
    'Der Name der zu deaktivierenden Erweiterung.',
  'The scope to disable the extension in.':
    'Der Bereich, in dem die Erweiterung deaktiviert werden soll.',
  'Extension "{{name}}" successfully disabled for scope "{{scope}}".':
    'Erweiterung "{{name}}" erfolgreich für Bereich "{{scope}}" deaktiviert.',
  'Extension "{{name}}" successfully updated: {{oldVersion}} → {{newVersion}}.':
    'Erweiterung "{{name}}" erfolgreich aktualisiert: {{oldVersion}} → {{newVersion}}.',
  'Unable to install extension "{{name}}" due to missing install metadata':
    'Erweiterung "{{name}}" kann aufgrund fehlender Installationsmetadaten nicht installiert werden',
  'Extension "{{name}}" is already up to date.':
    'Erweiterung "{{name}}" ist bereits aktuell.',
  'Updates all extensions or a named extension to the latest version.':
    'Aktualisiert alle Erweiterungen oder eine benannte Erweiterung auf die neueste Version.',
  'The name of the extension to update.':
    'Der Name der zu aktualisierenden Erweiterung.',
  'Update all extensions.': 'Alle Erweiterungen aktualisieren.',
  'Either an extension name or --all must be provided':
    'Entweder ein Erweiterungsname oder --all muss angegeben werden',
  'List installed extensions': 'Installierte Erweiterungen auflisten',
  'Lists installed extensions.': 'Listet installierte Erweiterungen auf.',
  'Path:': 'Pfad:',
  'Source:': 'Quelle:',
  'Type:': 'Typ:',
  'Release tag:': 'Release-Tag:',
  'Enabled (User):': 'Aktiviert (Benutzer):',
  'Enabled (Workspace):': 'Aktiviert (Arbeitsbereich):',
  'Workspaces:': 'Arbeitsbereiche:',
  'Include versioned extensions bound only to other workspaces.':
    'Versionierte Erweiterungen einbeziehen, die nur an andere Arbeitsbereiche gebunden sind.',
  'No extensions active in this workspace. Use --all to see all installed versions.':
    'In diesem Arbeitsbereich sind keine Erweiterungen aktiv. Verwenden Sie --all, um alle installierten Versionen anzuzeigen.',
  'Removes unreferenced versioned extensions.':
    'Entfernt nicht referenzierte versionierte Erweiterungen.',
  'Checks the Mod in a local extension and lists what runs in Qwen Code.':
    'Prüft den Mod in einer lokalen Erweiterung und listet auf, was in Qwen Code läuft.',
  'The directory of the extension.': 'Das Verzeichnis der Erweiterung.',
  'Show what would be pruned without modifying disk or store state.':
    'Zeigt an, was bereinigt würde, ohne Datenträger oder Store-Zustand zu ändern.',
  'Drop version bindings whose workspace directory no longer exists on disk before pruning.':
    'Entfernt vor dem Bereinigen Versionsbindungen, deren Arbeitsbereichsverzeichnis nicht mehr existiert.',
  'No unused extension versions to prune.':
    'Keine ungenutzten Erweiterungsversionen zum Bereinigen vorhanden.',
  'Would prune {{count}} stale workspace reference(s).':
    'Würde {{count}} veraltete Arbeitsbereichsreferenz(en) bereinigen.',
  'Pruned {{count}} stale workspace reference(s).':
    '{{count}} veraltete Arbeitsbereichsreferenz(en) bereinigt.',
  'Would prune {{name}} ({{slot}}) at {{directory}}':
    'Würde {{name}} ({{slot}}) unter {{directory}} bereinigen',
  'Pruned {{name}} ({{slot}}) at {{directory}}':
    '{{name}} ({{slot}}) unter {{directory}} bereinigt',
  'Version slot shown by extensions list --all, or "primary" for the global install.':
    'Versions-Slot aus extensions list --all oder "primary" für die globale Installation.',
  'Extension "{{name}}" matching slot "{{slot}}" not found.':
    'Erweiterung "{{name}}" mit Slot "{{slot}}" nicht gefunden.',
  'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.':
    'Mehrere Erweiterungen passen zu "{{name}}" und Slot "{{slot}}". Verwenden Sie den Erweiterungsnamen.',
  'Install a new version of "{{name}}" with --scope workspace to switch this workspace to it.':
    'Installieren Sie eine neue Version von "{{name}}" mit --scope workspace, um diesen Arbeitsbereich darauf umzustellen.',
  'Context files:': 'Kontextdateien:',
  'MCP servers:': 'MCP-Server:',
  'Link extension failed to install.':
    'Verknüpfte Erweiterung konnte nicht installiert werden.',
  'Extension "{{name}}" linked successfully and enabled.':
    'Erweiterung "{{name}}" erfolgreich verknüpft und aktiviert.',
  'Links an extension from a local path. Updates made to the local path will always be reflected.':
    'Verknüpft eine Erweiterung von einem lokalen Pfad. Änderungen am lokalen Pfad werden immer widergespiegelt.',
  'The name of the extension to link.':
    'Der Name der zu verknüpfenden Erweiterung.',
  'Set a specific setting for an extension.':
    'Legt eine bestimmte Einstellung für eine Erweiterung fest.',
  'Name of the extension to configure.':
    'Name der zu konfigurierenden Erweiterung.',
  'The setting to configure (name or env var).':
    'Die zu konfigurierende Einstellung (Name oder Umgebungsvariable).',
  'The scope to set the setting in.':
    'Der Bereich, in dem die Einstellung gesetzt werden soll.',
  'List all settings for an extension.':
    'Listet alle Einstellungen einer Erweiterung auf.',
  'Name of the extension.': 'Name der Erweiterung.',
  'Extension "{{name}}" has no settings to configure.':
    'Erweiterung "{{name}}" hat keine zu konfigurierenden Einstellungen.',
  'Settings for "{{name}}":': 'Einstellungen für "{{name}}":',
  '(workspace)': '(Arbeitsbereich)',
  '(workspace default)': '(Arbeitsbereichsstandard)',
  '(user)': '(Benutzer)',
  '[not set]': '[nicht gesetzt]',
  '[value stored in keychain]': '[Wert in Schlüsselbund gespeichert]',
  'Manage extension settings.': 'Erweiterungseinstellungen verwalten.',
  'You need to specify a command (set or list).':
    'Sie müssen einen Befehl angeben (set oder list).',
  // ============================================================================
  // Plugin Choice / Marketplace
  // ============================================================================
  'No plugins available in this marketplace.':
    'In diesem Marketplace sind keine Plugins verfügbar.',
  'Select a plugin to install from marketplace "{{name}}":':
    'Wählen Sie ein Plugin zur Installation aus dem Marketplace "{{name}}":',
  'Plugin selection cancelled.': 'Plugin-Auswahl abgebrochen.',
  'Select a plugin from "{{name}}"': 'Plugin aus "{{name}}" auswählen',
  'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel':
    'Verwenden Sie ↑↓ oder j/k zum Navigieren, Enter zum Auswählen, Escape zum Abbrechen',
  '{{count}} more above': '{{count}} weitere oben',
  '{{count}} more below': '{{count}} weitere unten',
  'manage IDE integration': 'IDE-Integration verwalten',
  'check status of IDE integration': 'Status der IDE-Integration prüfen',
  'install required IDE companion for {{ideName}}':
    'Erforderlichen IDE-Begleiter für {{ideName}} installieren',
  'enable IDE integration': 'IDE-Integration aktivieren',
  'disable IDE integration': 'IDE-Integration deaktivieren',
  'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.':
    'Die IDE-Integration wird in Ihrer aktuellen Umgebung nicht unterstützt. Um diese Funktion zu nutzen, führen Sie Qwen Code in einer dieser unterstützten IDEs aus: VS Code oder VS-Code-Forks.',
  'Set up GitHub Actions': 'GitHub Actions einrichten',
  'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)':
    'Terminal-Tastenbelegungen für mehrzeilige Eingabe konfigurieren (VS Code, Cursor, Windsurf, Trae)',
  'Please restart your terminal for the changes to take effect.':
    'Bitte starten Sie Ihr Terminal neu, damit die Änderungen wirksam werden.',
  'Failed to configure terminal: {{error}}':
    'Fehler beim Konfigurieren des Terminals: {{error}}',
  'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.':
    'Der Konfigurationspfad von {{terminalName}} konnte unter Windows nicht ermittelt werden: Die Umgebungsvariable APPDATA ist nicht gesetzt.',
  '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.':
    '{{terminalName}} keybindings.json existiert, ist aber kein gültiges JSON-Array. Bitte korrigieren Sie die Datei manuell oder löschen Sie sie, um automatische Konfiguration zu ermöglichen.',
  'File: {{file}}': 'Datei: {{file}}',
  'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.':
    'Fehler beim Parsen von {{terminalName}} keybindings.json. Die Datei enthält ungültiges JSON. Bitte korrigieren Sie die Datei manuell oder löschen Sie sie, um automatische Konfiguration zu ermöglichen.',
  'Error: {{error}}': 'Fehler: {{error}}',
  'Shift+Enter binding already exists':
    'Shift+Enter-Belegung existiert bereits',
  'Ctrl+Enter binding already exists': 'Ctrl+Enter-Belegung existiert bereits',
  'Existing keybindings detected. Will not modify to avoid conflicts.':
    'Bestehende Tastenbelegungen erkannt. Keine Änderungen, um Konflikte zu vermeiden.',
  'Please check and modify manually if needed: {{file}}':
    'Bitte prüfen und bei Bedarf manuell ändern: {{file}}',
  'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.':
    'Tastenbelegungen für Shift+Enter und Ctrl+Enter zu {{terminalName}} hinzugefügt.',
  'Modified: {{file}}': 'Geändert: {{file}}',
  '{{terminalName}} keybindings already configured.':
    '{{terminalName}}-Tastenbelegungen bereits konfiguriert.',
  'Failed to configure {{terminalName}}.':
    'Fehler beim Konfigurieren von {{terminalName}}.',
  'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).':
    'Ihr Terminal ist bereits optimal für mehrzeilige Eingaben konfiguriert (Shift+Enter und Ctrl+Enter).',
  // ============================================================================
  // Commands - Hooks
  // ============================================================================
  'Manage Qwen Code hooks': 'Hooks von Qwen Code verwalten',
  'List all configured hooks': 'Alle konfigurierten Hooks auflisten',
  'No hooks were loaded.': 'Es wurden keine Hooks geladen.',
  'skipped (invalid args)': 'übersprungen (ungültige Argumente)',
  // Hooks - Dialog
  Hooks: 'Hooks',
  'A hook stopped the turn: {{reason}}':
    'Ein Hook hat die Runde beendet: {{reason}}',
  'Loading hooks...': 'Hooks werden geladen...',
  'Error loading hooks:': 'Fehler beim Laden der Hooks:',
  'Press Escape to close': 'Escape zum Schließen drücken',
  'Press Escape, Ctrl+C, or Ctrl+D to cancel':
    'Escape, Ctrl+C oder Ctrl+D zum Abbrechen',
  'Press Space, Enter, or Escape to dismiss':
    'Leertaste, Enter oder Escape zum Schließen',
  'No hook selected': 'Kein Hook ausgewählt',
  // Hooks - List Step
  'No hook events found.': 'Keine Hook-Ereignisse gefunden.',
  '{{count}} hook configured': '{{count}} Hook konfiguriert',
  '{{count}} hooks configured': '{{count}} Hooks konfiguriert',
  'Reopen this menu to reload hook definitions.':
    'Öffnen Sie dieses Menü erneut, um Hook-Definitionen neu zu laden.',
  'Hook controls and HTTP security settings require a restart.':
    'Hook-Steuerungsoptionen und HTTP-Sicherheitseinstellungen erfordern einen Neustart.',
  'Failed to reload hook definitions: {{error}}':
    'Hook-Definitionen konnten nicht neu geladen werden: {{error}}',
  'Enter to select · Esc to cancel': 'Enter zum Auswählen · Esc zum Abbrechen',
  // Hooks - Detail Step
  'Exit codes:': 'Exit-Codes:',
  'Configured hooks:': 'Konfigurierte Hooks:',
  'No hooks configured for this event.':
    'Für dieses Ereignis sind keine Hooks konfiguriert.',
  'To add hooks, edit settings.json directly or ask Qwen.':
    'Um Hooks hinzuzufügen, bearbeiten Sie settings.json direkt oder fragen Sie Qwen.',
  'Enter to select · Esc to go back':
    'Enter zum Auswählen · Esc zum Zurückgehen',
  // Hooks - Config Detail Step
  'Hook details': 'Hook-Details',
  'Event:': 'Ereignis:',
  'Extension:': 'Erweiterung:',
  'Desc:': 'Beschreibung:',
  'No hook config selected': 'Keine Hook-Konfiguration ausgewählt',
  'To modify or remove this hook, edit settings.json directly or ask Qwen to help.':
    'Um diesen Hook zu ändern oder zu entfernen, bearbeiten Sie settings.json direkt oder fragen Sie Qwen.',
  'Safe mode is on, so no hooks run in this session.':
    'Der Sicherheitsmodus ist aktiv, daher werden in dieser Sitzung keine Hooks ausgeführt.',
  'Bare mode is on, so no hooks run in this session.':
    'Der Bare-Modus ist aktiv, daher werden in dieser Sitzung keine Hooks ausgeführt.',
  'All hooks are disabled by the disableAllHooks setting.':
    'Alle Hooks sind durch die Einstellung disableAllHooks deaktiviert.',
  'Timeout:': 'Zeitlimit:',
  'Status message:': 'Statusmeldung:',
  'Condition:': 'Bedingung:',
  'Options:': 'Optionen:',
  'Skill:': 'Skill:',
  'runs in background': 'läuft im Hintergrund',
  'runs once': 'läuft einmal',
  sequential: 'sequenziell',
  // Hooks - Disabled Step
  'Hook Configuration - Disabled': 'Hook-Konfiguration - Deaktiviert',
  'All hooks are currently disabled. You have {{count}} that are not running.':
    'Alle Hooks sind derzeit deaktiviert. Nicht ausgeführt: {{count}}.',
  '{{count}} configured hook': '{{count}} konfigurierter Hook',
  '{{count}} configured hooks': '{{count}} konfigurierte Hooks',
  'When hooks are disabled:': 'Wenn Hooks deaktiviert sind:',
  'No hook commands will execute': 'Es werden keine Hook-Befehle ausgeführt',
  'StatusLine will not be displayed': 'StatusLine wird nicht angezeigt',
  'Tool operations will proceed without hook validation':
    'Tool-Operationen werden ohne Hook-Validierung fortgesetzt',
  'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.':
    'Um Hooks wieder zu aktivieren, entfernen Sie "disableAllHooks" aus settings.json oder fragen Sie Qwen Code.',
  // Hooks - Source
  Project: 'Projekt',
  User: 'Benutzer',
  Skill: 'Skill',
  System: 'System',
  Extension: 'Erweiterung',
  'Local Settings': 'Lokale Einstellungen',
  'User Settings': 'Benutzereinstellungen',
  'System Settings': 'Systemeinstellungen',
  Extensions: 'Erweiterungen',
  'Session (temporary)': 'Sitzung (temporär)',
  // Hooks - Event Descriptions (short)
  'Before tool execution': 'Vor der Tool-Ausführung',
  'After tool execution': 'Nach der Tool-Ausführung',
  'After tool execution fails': 'Wenn die Tool-Ausführung fehlschlägt',
  'When notifications are sent': 'Wenn Benachrichtigungen gesendet werden',
  'When the user submits a prompt': 'Wenn ein Prompt abgesendet wird',
  'When a slash command expands into a prompt':
    'Wenn ein Slash-Befehl zu einem Prompt erweitert wird',
  'When a new session is started': 'Wenn eine neue Sitzung gestartet wird',
  'Right before Qwen Code concludes its response':
    'Direkt bevor Qwen Code seine Antwort abschließt',
  'When a subagent (Agent tool call) is started':
    'Wenn ein Subagent (Agent-Tool-Aufruf) gestartet wird',
  'Right before a subagent concludes its response':
    'Direkt bevor ein Subagent seine Antwort abschließt',
  'Before conversation compaction': 'Vor der Gesprächskomprimierung',
  'When a session is ending': 'Wenn eine Sitzung endet',
  'When a permission dialog is displayed':
    'Wenn ein Berechtigungsdialog angezeigt wird',
  'When a new todo item is created':
    'Wenn ein neues Todo-Element erstellt wird',
  'When a todo item is marked as completed':
    'Wenn ein Todo-Element als erledigt markiert wird',
  // Hooks - Event Descriptions (detailed)
  'Input to command is JSON of tool call arguments.':
    'Die Eingabe an den Befehl ist JSON der Tool-Aufruf-Argumente.',
  'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).':
    'Die Eingabe an den Befehl ist JSON mit den Feldern "inputs" (Tool-Aufruf-Argumente) und "response" (Tool-Aufruf-Antwort).',
  'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.':
    'Die Eingabe an den Befehl ist JSON mit tool_name, tool_input, tool_use_id, error, error_type, is_interrupt und is_timeout.',
  'Input to command is JSON with notification message and type.':
    'Die Eingabe an den Befehl ist JSON mit Benachrichtigungsnachricht und -typ.',
  'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).':
    'Die Eingabe für den Befehl ist JSON mit "prompt" (dem aktuellen modellgebundenen Prompt) und optional "submitted_prompt" (der an einer unterstützten Übermittlungsgrenze erfassten Textprojektion).',
  'Input to command is JSON with command_name, command_args, and expanded prompt text.':
    'Die Eingabe an den Befehl ist JSON mit command_name, command_args und erweitertem Prompt-Text.',
  'Input to command is JSON with session start source.':
    'Die Eingabe an den Befehl ist JSON mit der Sitzungsstart-Quelle.',
  'Input to command is JSON with session end reason.':
    'Die Eingabe an den Befehl ist JSON mit dem Sitzungsende-Grund.',
  'Input to command is JSON with agent_id and agent_type.':
    'Die Eingabe an den Befehl ist JSON mit agent_id und agent_type.',
  'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.':
    'Die Eingabe an den Befehl ist JSON mit agent_id, agent_type und agent_transcript_path.',
  'Input to command is JSON with compaction details.':
    'Die Eingabe an den Befehl ist JSON mit Komprimierungsdetails.',
  'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.':
    'Die Eingabe an den Befehl ist JSON mit tool_name, tool_input und tool_use_id. Ausgabe ist JSON mit hookSpecificOutput, das die Entscheidung zum Zulassen oder Ablehnen enthält.',
  'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'Die Eingabe an den Befehl ist JSON mit todo_id, todo_content, todo_status, all_todos und phase. In validation ist die Ausgabe JSON mit decision (allow/block/deny) und reason. In postWrite wird block/deny ignoriert.',
  'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'Die Eingabe an den Befehl ist JSON mit todo_id, todo_content, previous_status, all_todos und phase. In validation ist die Ausgabe JSON mit decision (allow/block/deny) und reason. In postWrite wird block/deny ignoriert.',
  // Hooks - Exit Code Descriptions
  'stdout/stderr not shown': 'stdout/stderr nicht angezeigt',
  'show stderr to model and continue conversation':
    'stderr dem Modell anzeigen und Unterhaltung fortsetzen',
  'show stderr to user only': 'stderr nur dem Benutzer anzeigen',
  'stdout shown in transcript mode (ctrl+o)':
    'stdout im Transkriptmodus angezeigt (ctrl+o)',
  'show stderr to model immediately': 'stderr sofort dem Modell anzeigen',
  'show stderr to user only but continue with tool call':
    'stderr nur dem Benutzer anzeigen, aber mit Tool-Aufruf fortfahren',
  'block processing, erase original prompt, and show stderr to user only':
    'Verarbeitung blockieren, ursprünglichen Prompt löschen und stderr nur dem Benutzer anzeigen',
  'block expanded prompt submission and show stderr to user only':
    'Einreichen des erweiterten Prompts blockieren und stderr nur dem Benutzer anzeigen',
  'stdout shown to Qwen': 'stdout wird Qwen angezeigt',
  'show stderr to user only (blocking errors ignored)':
    'stderr nur dem Benutzer anzeigen (Blockierungsfehler ignoriert)',
  'command completes successfully': 'Befehl erfolgreich abgeschlossen',
  'stdout shown to subagent': 'stdout wird dem Subagenten angezeigt',
  'show stderr to subagent and continue having it run':
    'stderr dem Subagenten anzeigen und ihn weiterlaufen lassen',
  'stdout appended as custom compact instructions':
    'stdout als benutzerdefinierte Komprimierungsanweisungen angehängt',
  'block compaction': 'Komprimierung blockieren',
  'show stderr to user only but continue with compaction':
    'stderr nur dem Benutzer anzeigen, aber mit Komprimierung fortfahren',
  'use hook decision if provided':
    'Hook-Entscheidung verwenden, falls bereitgestellt',
  'allow todo creation': 'Todo-Erstellung zulassen',
  'block todo creation and show reason to model':
    'Todo-Erstellung blockieren und Grund dem Modell anzeigen',
  'allow todo completion': 'Todo-Abschluss zulassen',
  'block todo completion and show reason to model':
    'Todo-Abschluss blockieren und Grund dem Modell anzeigen',
  // Hooks - Messages
  'Config not loaded.': 'Konfiguration nicht geladen.',
  'Hooks are not enabled. Enable hooks in settings to use this feature.':
    'Hooks sind nicht aktiviert. Aktivieren Sie Hooks in den Einstellungen, um diese Funktion zu nutzen.',
  // ============================================================================
  // Commands - Session Export
  // ============================================================================
  'Export current session message history to a file':
    'Den Nachrichtenverlauf der aktuellen Sitzung in eine Datei exportieren',
  'Export session to HTML format': 'Sitzung in das HTML-Format exportieren',
  'Export session to JSON format': 'Sitzung in das JSON-Format exportieren',
  'Export session to JSONL format (one message per line)':
    'Sitzung in das JSONL-Format exportieren (eine Nachricht pro Zeile)',
  'Export session to markdown format':
    'Sitzung in das Markdown-Format exportieren',

  // ============================================================================
  // Commands - Insights
  // ============================================================================
  'generate personalized programming insights from your chat history':
    'Personalisierte Programmier-Einblicke aus Ihrem Chatverlauf generieren',

  // ============================================================================
  // Commands - Session History
  // ============================================================================
  'Resume a previous session': 'Eine vorherige Sitzung fortsetzen',
  'Fork the current conversation into a new session':
    'Die aktuelle Unterhaltung in eine neue Sitzung verzweigen',
  'Spawn a background agent that inherits the full conversation':
    'Einen Hintergrund-Agenten starten, der die gesamte Unterhaltung übernimmt',
  'Please provide a directive. Usage: /fork <directive>':
    'Bitte geben Sie eine Anweisung an. Verwendung: /fork <Anweisung>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'Während eine Antwort oder ein Tool-Aufruf läuft, kann kein Hintergrund-Fork erstellt werden. Warten Sie, bis der Vorgang abgeschlossen ist, oder bearbeiten Sie den ausstehenden Tool-Aufruf.',
  'Cannot fork before the first conversation turn.':
    'Vor der ersten Gesprächsrunde kann kein Fork erstellt werden.',
  'The agent tool is unavailable; cannot fork.':
    'Das Agent-Tool ist nicht verfügbar; Fork kann nicht gestartet werden.',
  'Failed to launch fork: {{error}}':
    'Fork konnte nicht gestartet werden: {{error}}',
  'the background agent could not be started.':
    'der Hintergrund-Agent konnte nicht gestartet werden.',
  'User launched a background fork via /fork: {{directive}}':
    'Hintergrund-Fork über /fork gestartet: {{directive}}',
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.':
    'In einen Hintergrund-Agenten verzweigt. Er übernimmt diese Unterhaltung und läuft ohne zu blockieren — verfolgen Sie ihn im Hintergrundaufgaben-Panel; er meldet sich nach Abschluss zurück.',
  'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'Während eine Antwort oder ein Tool-Aufruf läuft, kann keine Verzweigung erstellt werden. Warten Sie, bis der Vorgang abgeschlossen ist, oder bearbeiten Sie den ausstehenden Tool-Aufruf.',
  'No conversation to branch.': 'Keine Unterhaltung zum Verzweigen vorhanden.',
  'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested':
    'Einen Tool-Aufruf wiederherstellen. Dadurch werden Unterhaltungs- und Dateiverlauf auf den Zustand zurückgesetzt, in dem der Tool-Aufruf vorgeschlagen wurde',
  'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.':
    'Terminal-Typ konnte nicht erkannt werden. Unterstützte Terminals: VS Code, Cursor, Windsurf und Trae.',
  'Terminal "{{terminal}}" is not supported yet.':
    'Terminal "{{terminal}}" wird noch nicht unterstützt.',

  // ============================================================================
  // Commands - Language
  // ============================================================================
  'Invalid language. Available: {{options}}':
    'Ungültige Sprache. Verfügbar: {{options}}',
  'Language subcommands do not accept additional arguments.':
    'Sprach-Unterbefehle akzeptieren keine zusätzlichen Argumente.',
  'Current UI language: {{lang}}': 'Aktuelle UI-Sprache: {{lang}}',
  'Current LLM output language: {{lang}}':
    'Aktuelle LLM-Ausgabesprache: {{lang}}',
  'Set UI language': 'UI-Sprache festlegen',
  'Set LLM output language': 'LLM-Ausgabesprache festlegen',
  'Usage: /language ui [{{options}}]': 'Verwendung: /language ui [{{options}}]',
  'Usage: /language output <language>':
    'Verwendung: /language output <Sprache>',
  'Example: /language output 中文': 'Beispiel: /language output Deutsch',
  'Example: /language output English': 'Beispiel: /language output Englisch',
  'Example: /language output 日本語': 'Beispiel: /language output Japanisch',
  'UI language changed to {{lang}}': 'UI-Sprache geändert zu {{lang}}',
  'LLM output language set to {{lang}}':
    'LLM-Ausgabesprache auf {{lang}} gesetzt',
  'Please restart the application for the changes to take effect.':
    'Bitte starten Sie die Anwendung neu, damit die Änderungen wirksam werden.',
  'Failed to generate LLM output language rule file: {{error}}':
    'Fehler beim Generieren der Regeldatei für die LLM-Ausgabesprache: {{error}}',
  'Invalid command. Available subcommands:':
    'Ungültiger Befehl. Verfügbare Unterbefehle:',
  'Available subcommands:': 'Verfügbare Unterbefehle:',
  'To request additional UI language packs, please open an issue on GitHub.':
    'Um zusätzliche UI-Sprachpakete anzufordern, öffnen Sie bitte ein Issue auf GitHub.',
  'Available options:': 'Verfügbare Optionen:',
  'Set UI language to {{name}}': 'UI-Sprache auf {{name}} setzen',

  // ============================================================================
  // Commands - Approval Mode
  // ============================================================================
  'Tool Approval Mode': 'Tool-Genehmigungsmodus',
  'Analyze only, do not modify files or execute commands':
    'Nur analysieren, keine Dateien ändern oder Befehle ausführen',
  'Require approval for file edits or shell commands':
    'Genehmigung für Dateibearbeitungen oder Shell-Befehle erforderlich',
  'Automatically approve file edits':
    'Dateibearbeitungen automatisch genehmigen',
  'Use classifier to automatically approve safe tool calls':
    'Klassifikator verwenden, um sichere Tool-Aufrufe automatisch zu genehmigen',
  'Automatically approve all tools': 'Alle Tools automatisch genehmigen',
  'Workspace approval mode exists and takes priority. User-level change will have no effect.':
    'Ein Genehmigungsmodus für den Arbeitsbereich existiert und hat Vorrang. Die Änderung auf Benutzerebene hat keine Wirkung.',
  'Apply To': 'Anwenden auf',
  'Workspace Settings': 'Arbeitsbereich-Einstellungen',
  'Open auto-memory folder': 'Auto-Speicher-Ordner öffnen',
  'Auto-memory: {{status}}': 'Auto-Speicher: {{status}}',
  'Auto-dream: {{status}} · {{lastDream}} · /dream to run':
    'Auto-Konsolidierung: {{status}} · {{lastDream}} · /dream zum Ausführen',
  'Auto-skill: {{status}}': 'Auto-Skill: {{status}}',
  never: 'nie',
  on: 'ein',
  off: 'aus',
  'Remove matching entries from managed auto-memory.':
    'Passende Einträge aus dem verwalteten Auto-Speicher entfernen.',
  'Usage: /forget <memory text to remove>':
    'Verwendung: /forget <zu entfernender Erinnerungstext>',
  'No managed auto-memory entries matched: {{query}}':
    'Keine verwalteten Auto-Speicher-Einträge gefunden: {{query}}',
  'Bind a GitHub pull request to this session':
    'GitHub-Pull-Request an diese Sitzung binden',
  'Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Verwendung: /pr [Nummer | url | ~Nummer | unbind <Nummer | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'No PRs bound to this session.': 'An diese Sitzung sind keine PRs gebunden.',
  'Bound PRs: {{list}}': 'Gebundene PRs: {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Ungültiger PR-Verweis. Verwendung: /pr [Nummer | url | ~Nummer | unbind <Nummer | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.':
    'PR #{{number}} konnte über gh nicht aufgelöst werden. Geben Sie stattdessen die vollständige PR-URL an.',
  'Bound PR #{{number}} to this session: {{url}}':
    'PR #{{number}} wurde an diese Sitzung gebunden: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}':
    'PR #{{number}} ist bereits an diese Sitzung gebunden: {{url}}',
  'Failed to bind PR #{{number}}.':
    'PR #{{number}} konnte nicht gebunden werden.',
  'Failed to bind PR #{{number}}: {{message}}':
    'PR #{{number}} konnte nicht gebunden werden: {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}':
    'Bindung von PR #{{number}} an diese Sitzung gelöst: {{url}}',
  'PR #{{number}} is not bound to this session.':
    'PR #{{number}} ist nicht an diese Sitzung gebunden.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}':
    'PR #{{number}} ist in dieser Sitzung an eine andere URL gebunden: {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}':
    'Bindung von PR #{{number}} konnte nicht gelöst werden: {{message}}',
  'Could not read the PR bindings for this session.':
    'Die PR-Bindungen dieser Sitzung konnten nicht gelesen werden.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.':
    'GitHub CLI (gh) ist nicht verfügbar oder hat das Zeitlimit überschritten. Geben Sie die vollständige PR-URL an, um ohne gh zu binden.',
  'Consolidate managed auto-memory topic files.':
    'Verwaltete Auto-Speicher-Themendateien konsolidieren.',
  'Import MCP servers from Claude configs':
    'MCP-Server aus Claude-Konfigurationen importieren',
  'Could not retrieve tool registry.':
    'Tool-Register konnte nicht abgerufen werden.',
  "Successfully authenticated and refreshed tools for '{{name}}'.":
    "Erfolgreich authentifiziert und Tools für '{{name}}' aktualisiert.",
  "Re-discovering tools from '{{name}}'...":
    "Tools von '{{name}}' werden neu erkannt...",
  "Discovered {{count}} tool(s) from '{{name}}'.":
    "{{count}} Tool(s) von '{{name}}' erkannt.",
  'Authentication complete. Returning to server details...':
    'Authentifizierung abgeschlossen. Zurück zu den Serverdetails...',
  'Authentication successful.': 'Authentifizierung erfolgreich.',
  // =========================================================
  // Commands - Summary
  // ============================================================================
  'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md':
    'Projektzusammenfassung generieren und in .qwen/PROJECT_SUMMARY.md speichern',
  'No chat client available to generate summary.':
    'Kein Chat-Client verfügbar, um Zusammenfassung zu generieren.',
  'Already generating summary, wait for previous request to complete':
    'Zusammenfassung wird bereits generiert, warten Sie auf Abschluss der vorherigen Anfrage',
  'No conversation found to summarize.':
    'Kein Gespräch zum Zusammenfassen gefunden.',
  'Summary path already exists and is not a generated summary: {{path}}':
    'Der Zusammenfassungspfad existiert bereits und ist keine generierte Zusammenfassung: {{path}}',
  'Summary path must be within the project root.':
    'Der Zusammenfassungspfad muss sich im Projektstammverzeichnis befinden.',
  'Summary path resolves to an existing directory: {{path}}':
    'Der Zusammenfassungspfad verweist auf ein vorhandenes Verzeichnis: {{path}}',
  'Summary path ends with a separator but is an existing file: {{path}}':
    'Der Zusammenfassungspfad endet mit einem Trennzeichen, ist aber eine vorhandene Datei: {{path}}',
  'Failed to generate project context summary: {{error}}':
    'Fehler beim Generieren der Projektkontextzusammenfassung: {{error}}',
  'Saved project summary to {{filePathForDisplay}}.':
    'Projektzusammenfassung gespeichert unter {{filePathForDisplay}}.',
  'Saving project summary...': 'Projektzusammenfassung wird gespeichert...',
  'Generating project summary...': 'Projektzusammenfassung wird generiert...',
  'Processing summary...': 'Projektzusammenfassung wird verarbeitet...',
  'Project summary generated and saved successfully!':
    'Projektzusammenfassung wurde erfolgreich erstellt und gespeichert!',
  'Saved to: {{filePath}}': 'Gespeichert unter: {{filePath}}',
  'Stopped because': 'Angehalten, weil',
  'Failed to generate summary - no text content received from LLM response':
    'Fehler beim Generieren der Zusammenfassung - kein Textinhalt von LLM-Antwort erhalten',

  // ============================================================================
  // Commands - Model
  // ============================================================================
  'Switch the model for this session (--fast for suggestion model, [model-id] to switch immediately).':
    'Modell für diese Sitzung wechseln (--fast für das Vorschlagsmodell, [model-id] für sofortigen Wechsel).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, [model-id] to switch immediately).':
    'Modell für diese Sitzung wechseln (--fast für das Vorschlagsmodell, --voice für das Spracherkennungsmodell, [model-id] für sofortigen Wechsel).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Modell für diese Sitzung wechseln (--fast für das Vorschlagsmodell, --voice für das Spracherkennungsmodell, --vision für das Vision-Bridge-Modell, --project zum Speichern in den Projekteinstellungen, --global zum Speichern in den Benutzereinstellungen, [model-id] für sofortigen Wechsel oder [model-id] [prompt], um einen einzelnen Prompt mit einem anderen Modell auszuführen; der Inline-Prompt wird unverändert und ohne @file-Auflösung gesendet).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --video for the video generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Modell für diese Sitzung wechseln (--fast für das Vorschlagsmodell, --voice für das Spracherkennungsmodell, --vision für das Vision-Bridge-Modell, --compaction für das Modell zur Chat-Komprimierung, --image für das Bildgenerierungsmodell, --video für das Videogenerierungsmodell, --project zum Speichern in den Projekteinstellungen, --global zum Speichern in den Benutzereinstellungen, [model-id] für sofortigen Wechsel oder [model-id] [prompt], um einen einzelnen Prompt mit einem anderen Modell auszuführen; der Inline-Prompt wird unverändert und ohne @file-Auflösung gesendet).',
  "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.":
    "Ein einmaliger Modellwechsel per Inline-Prompt wird in diesem Modus nicht unterstützt. Führen Sie zuerst '/model {{model}}' aus und senden Sie dann Ihren Prompt.",
  "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.":
    "Ein einmaliger Modellwechsel per Inline-Prompt kann den Anbieter nicht wechseln. '{{model}}' gehört zu einem anderen Anbieter. Führen Sie zuerst '/model {{model}}' aus und senden Sie dann Ihren Prompt.",
  "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.":
    "⚠ '{{model}}' ist nicht als bildfähiges Modell bekannt; die Vision-Bridge kann bei Bildern fehlschlagen.",
  'Set a lighter model for prompt suggestions and speculative execution':
    'Leichteres Modell für Eingabevorschläge und spekulative Ausführung festlegen',
  'Toggle voice dictation input': 'Spracheingabe per Diktat umschalten',
  'Set the model for voice transcription': 'Spracherkennungsmodell festlegen',
  'Set the image-capable model used to transcribe images for a text-only main model':
    'Bildfähiges Modell festlegen, das Bilder für ein reines Text-Hauptmodell in Text umsetzt',
  'Set the model used to generate images':
    'Modell für die Bildgenerierung festlegen',
  'Set the model used for chat compression (auto-compaction)':
    'Modell für die Chat-Komprimierung festlegen (automatische Komprimierung)',
  'Persist the model selection to the project settings (workspace scope)':
    'Modellauswahl in den Projekteinstellungen speichern (Arbeitsbereich)',
  'Persist the model selection to the user settings (global scope)':
    'Modellauswahl in den Benutzereinstellungen speichern (global)',
  'Select Fast Model': 'Schnelles Modell auswählen',
  'Select Vision Model': 'Vision-Modell auswählen',
  'Video API': 'Video-API',
  'Video Model': 'Videomodell',
  'Select Video Model': 'Videomodell auswählen',
  'Selected video model is unavailable.':
    'Das ausgewählte Videomodell ist nicht verfügbar.',
  'Set the model used to generate videos':
    'Modell für die Videogenerierung festlegen',
  'Choose a unique video route with /model --video. Set videoOnly, videoProtocol, an HTTPS baseUrl and envKey in modelProviders.':
    'Wählen Sie mit /model --video eine eindeutige Videoroute. Legen Sie in modelProviders videoOnly, videoProtocol, eine HTTPS-baseUrl und envKey fest.',
  'Select Image Model': 'Bildmodell auswählen',
  'Select Compaction Model': 'Komprimierungsmodell auswählen',
  'Select Voice Model': 'Spracherkennungsmodell auswählen',
  'Vision Model': 'Vision-Modell',
  'Image Model': 'Bildmodell',
  'Compaction Model': 'Komprimierungsmodell',
  'Compaction model override cleared':
    'Abweichendes Komprimierungsmodell zurückgesetzt',
  'Current compaction model: {{compactionModel}}\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.':
    'Aktuelles Komprimierungsmodell: {{compactionModel}}\nMit "/model --compaction <model-id>" das Komprimierungsmodell festlegen oder mit "/model --compaction clear" die Abweichung zurücksetzen.',
  'not set (falls back to the main model)':
    'nicht gesetzt (verwendet das Hauptmodell)',
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --compaction without a model to choose from configured models.':
    'Konfigurieren Sie Modelle in settings.modelProviders und stellen Sie sicher, dass die erforderlichen Umgebungsvariablen gesetzt sind. Führen Sie im interaktiven Modus /auth aus, um Anbieter zu konfigurieren oder zu wechseln, oder /model --compaction ohne Modell, um aus den konfigurierten Modellen zu wählen.',
  'Voice Model': 'Spracherkennungsmodell',
  'No voice detected. Please start speaking':
    'Keine Stimme erkannt. Bitte sprechen',
  'Selected compaction model is unavailable.':
    'Das ausgewählte Komprimierungsmodell ist nicht verfügbar.',
  'Selected voice model is unavailable.':
    'Das ausgewählte Spracherkennungsmodell ist nicht verfügbar.',
  'Selected image model is unavailable.':
    'Das ausgewählte Bildmodell ist nicht verfügbar.',
  "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.":
    "Das Spracherkennungsmodell '{{model}}' ist mehrfach konfiguriert. Entfernen Sie doppelte Modell-IDs, bevor Sie es für die Sprachtranskription auswählen.",
  'Voice dictation: {{status}} (mode: {{mode}}, {{modelText}}).':
    'Sprachdiktat: {{status}} (Modus: {{mode}}, {{modelText}}).',
  'model: {{voiceModel}}': 'Modell: {{voiceModel}}',
  'no voice model selected': 'kein Spracherkennungsmodell ausgewählt',
  'Voice dictation disabled.': 'Sprachdiktat deaktiviert.',
  'Usage: /voice [hold|tap|off|status]':
    'Verwendung: /voice [hold|tap|off|status]',
  'No voice model selected. Run /model --voice to choose one before enabling voice dictation.':
    'Kein Spracherkennungsmodell ausgewählt. Wählen Sie mit /model --voice eines aus, bevor Sie das Sprachdiktat aktivieren.',
  'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using {{voiceModel}}.':
    'Sprachdiktat aktiviert (Tippmodus). Bei leerem Prompt zum Starten die Leertaste drücken; erneut drücken oder eine Sprechpause machen, um zu stoppen und zu senden. Modell: {{voiceModel}}.',
  'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with {{voiceModel}}.':
    'Sprachdiktat aktiviert (Haltemodus). Bei leerem Prompt die Leertaste gedrückt halten, um mit {{voiceModel}} zu diktieren.',
  'No models are configured.': 'Es sind keine Modelle konfiguriert.',
  'Configured models: {{models}}.': 'Konfigurierte Modelle: {{models}}.',
  'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.':
    'Konfigurieren Sie eine eindeutige Modell-ID in settings.modelProviders oder wählen Sie mit /model --voice ein verfügbares Modell aus.',
  "Voice model '{{modelName}}' is not configured.":
    "Das Spracherkennungsmodell '{{modelName}}' ist nicht konfiguriert.",
  "Voice model '{{modelName}}' cannot be used for transcription.":
    "Das Spracherkennungsmodell '{{modelName}}' kann nicht für die Transkription verwendet werden.",
  "Voice model '{{modelName}}' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.":
    "Das Spracherkennungsmodell '{{modelName}}' kann nicht für die Transkription verwendet werden. Konfigurieren Sie ein OpenAI-kompatibles Modell mit baseUrl in settings.modelProviders.",
  'Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.':
    'Konfigurieren Sie ein OpenAI-kompatibles Modell mit baseUrl in settings.modelProviders.',
  'Microphone access is denied. Enable it for your terminal in System Settings → Privacy & Security → Microphone, then restart voice dictation.':
    'Der Zugriff auf das Mikrofon wurde verweigert. Aktivieren Sie ihn für Ihr Terminal unter Systemeinstellungen → Datenschutz & Sicherheit → Mikrofon und starten Sie das Sprachdiktat neu.',
  'Voice dictation is not supported on {{platform}}.':
    'Sprachdiktat wird auf {{platform}} nicht unterstützt.',
  'Voice dictation needs microphone access, which is unavailable in this WSL session. Use WSLg/PulseAudio, or run Qwen Code on a host with a microphone.':
    'Sprachdiktat benötigt Zugriff auf das Mikrofon, der in dieser WSL-Sitzung nicht verfügbar ist. Verwenden Sie WSLg/PulseAudio oder führen Sie Qwen Code auf einem Host mit Mikrofon aus.',
  'Voice dictation needs microphone access. macOS will ask the first time you record — approve it, then start again. Your first recording may be empty while the dialog is open.':
    'Sprachdiktat benötigt Zugriff auf das Mikrofon. macOS fragt bei der ersten Aufnahme nach. Stimmen Sie zu und starten Sie dann erneut. Die erste Aufnahme kann leer sein, solange der Dialog geöffnet ist.',
  'Voice: recording': 'Sprache: wird aufgenommen',
  'Voice: transcribing': 'Sprache: wird transkribiert',
  'Voice: refining': 'Sprache: wird überarbeitet',
  'listening…': 'hört zu…',
  'transcribing…': 'wird transkribiert…',
  'refining…': 'wird überarbeitet…',
  'Content generator configuration not available.':
    'Inhaltsgenerator-Konfiguration nicht verfügbar.',
  'Authentication type not available.':
    'Authentifizierungstyp nicht verfügbar.',
  'No models available for the current authentication type ({{authType}}).':
    'Keine Modelle für den aktuellen Authentifizierungstyp ({{authType}}) verfügbar.',
  // Needs translation
  ' (not in model registry)': ' (nicht in der Modell-Registry)',

  // ============================================================================
  // Commands - Clear
  // ============================================================================
  'Starting a new session, resetting chat, and clearing terminal.':
    'Neue Sitzung wird gestartet, Chat wird zurückgesetzt und Terminal wird gelöscht.',
  'Starting a new session and clearing.':
    'Neue Sitzung wird gestartet und die Anzeige geleert.',

  // ============================================================================
  // Commands - Compress
  // ============================================================================
  'Already compressing, wait for previous request to complete':
    'Komprimierung läuft bereits, warten Sie auf Abschluss der vorherigen Anfrage',
  'Failed to compress chat history.':
    'Fehler beim Komprimieren des Chatverlaufs.',
  'Failed to compress chat history: {{error}}':
    'Fehler beim Komprimieren des Chatverlaufs: {{error}}',
  'Compressing chat history': 'Chatverlauf wird komprimiert',
  'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.':
    'Chatverlauf komprimiert von {{originalTokens}} auf {{newTokens}} Token.',
  'Compression was not beneficial for this history size.':
    'Komprimierung war für diese Verlaufsgröße nicht vorteilhaft.',
  'Chat history compression did not reduce size. This may indicate issues with the compression prompt.':
    'Chatverlauf-Komprimierung hat die Größe nicht reduziert. Dies kann auf Probleme mit dem Komprimierungs-Prompt hindeuten.',
  'Could not compress chat history due to a token counting error.':
    'Chatverlauf konnte aufgrund eines Token-Zählfehlers nicht komprimiert werden.',
  'Could not compress chat history because the compression summary was empty.':
    'Chatverlauf konnte nicht komprimiert werden, da die Komprimierungszusammenfassung leer war.',
  'Could not compress chat history because the compression summary was truncated.':
    'Chatverlauf konnte nicht komprimiert werden, da die Komprimierungszusammenfassung abgeschnitten wurde.',
  'Could not compress chat history due to an API error.':
    'Chatverlauf konnte aufgrund eines API-Fehlers nicht komprimiert werden.',
  'Could not compress chat history due to an API error: {{detail}}.':
    'Chatverlauf konnte aufgrund eines API-Fehlers nicht komprimiert werden: {{detail}}.',
  'Could not compress chat history because it is too large for the context window.':
    'Chatverlauf konnte nicht komprimiert werden, da er für das Kontextfenster zu groß ist.',
  // ============================================================================
  // Commands - Directory
  // ============================================================================
  'Configuration is not available.': 'Konfiguration ist nicht verfügbar.',
  'Please provide at least one path to add.':
    'Bitte geben Sie mindestens einen Pfad zum Hinzufügen an.',
  'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.':
    'Der Befehl /directory add wird in restriktiven Sandbox-Profilen nicht unterstützt. Bitte verwenden Sie --include-directories beim Starten der Sitzung.',
  "Error adding '{{path}}': {{error}}":
    "Fehler beim Hinzufügen von '{{path}}': {{error}}",
  'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}':
    'QWEN.md-Dateien aus folgenden Verzeichnissen erfolgreich hinzugefügt, falls vorhanden:\n- {{directories}}',
  'Error refreshing memory: {{error}}':
    'Fehler beim Aktualisieren des Speichers: {{error}}',
  'Successfully added directories:\n- {{directories}}':
    'Verzeichnisse erfolgreich hinzugefügt:\n- {{directories}}',
  'Current workspace directories:\n{{directories}}':
    'Aktuelle Arbeitsbereichsverzeichnisse:\n{{directories}}',

  // ============================================================================
  // Commands - Docs
  // ============================================================================
  'Please open the following URL in your browser to view the documentation:\n{{url}}':
    'Bitte öffnen Sie folgende URL in Ihrem Browser, um die Dokumentation anzusehen:\n{{url}}',
  'Opening documentation in your browser: {{url}}':
    'Dokumentation wird in Ihrem Browser geöffnet: {{url}}',

  // ============================================================================
  // Dialogs - Tool Confirmation
  // ============================================================================
  'Do you want to proceed?': 'Möchten Sie fortfahren?',
  'Yes, allow once': 'Ja, einmal erlauben',
  'Allow always': 'Immer erlauben',
  Yes: 'Ja',
  No: 'Nein',
  'No (esc)': 'Nein (Esc)',
  // MCP Management Dialog (translations for MCP UI components)
  'Manage MCP servers': 'MCP-Server verwalten',
  'Server Detail': 'Serverdetails',
  Tools: 'Werkzeuge',
  'Tool Detail': 'Tool-Details',
  'Loading...': 'Wird geladen...',
  'Unknown step': 'Unbekannter Schritt',
  'Esc to back': 'Esc zurück',
  '↑↓ to navigate · Enter to select · Esc to close':
    '↑↓ navigieren · Enter auswählen · Esc schließen',
  '↑↓ to navigate · Enter to select · Esc to back':
    '↑↓ navigieren · Enter auswählen · Esc zurück',
  '↑↓ to navigate · Enter to confirm · Esc to back':
    '↑↓ navigieren · Enter bestätigen · Esc zurück',
  'User Settings (global)': 'Benutzereinstellungen (global)',
  'Workspace Settings (project-specific)':
    'Arbeitsbereichseinstellungen (projektspezifisch)',
  'Disable server:': 'Server deaktivieren:',
  'Select where to add the server to the exclude list:':
    'Wählen Sie, wo der Server zur Ausschlussliste hinzugefügt werden soll:',
  'Press Enter to confirm, Esc to cancel':
    'Enter zum Bestätigen, Esc zum Abbrechen',
  Disable: 'Deaktivieren',
  Enable: 'Aktivieren',
  Authenticate: 'Authentifizieren',
  'Re-authenticate': 'Erneut authentifizieren',
  'Clear Authentication': 'Authentifizierung löschen',
  disabled: 'deaktiviert',
  enabled: 'aktiviert',
  'disabled (bare mode)': 'deaktiviert (Bare-Modus)',
  'disabled (safe mode)': 'deaktiviert (Sicherheitsmodus)',
  'disabled (disableAllHooks)': 'deaktiviert (disableAllHooks)',
  'disabled (not approved)': 'deaktiviert (nicht freigegeben)',
  'disabled (rejected)': 'deaktiviert (abgelehnt)',
  'disabled (folder not trusted)':
    'deaktiviert (Ordner nicht vertrauenswürdig)',
  'disabled (persistently disabled in settings)':
    'deaktiviert (dauerhaft in den Einstellungen deaktiviert)',
  'disabled (turned off for this session)':
    'deaktiviert (für diese Sitzung ausgeschaltet)',
  'disabled (auto-muted after repeated failures)':
    'deaktiviert (nach wiederholten Fehlern automatisch stummgeschaltet)',
  'Server:': 'Server:',
  Reconnect: 'Neu verbinden',
  'View tools': 'Tools anzeigen',
  'View resources': 'Ressourcen anzeigen',
  'Status:': 'Status:',
  'Key:': 'Schlüssel:',
  'Mute:': 'Stummschaltung:',
  'Mod:': 'Mod:',
  'not running: {{reason}}': 'läuft nicht: {{reason}}',
  'Skipped:': 'Inaktiv:',
  'hooks for {{events}}': 'Hooks für {{events}}',
  'Failures:': 'Fehler:',
  '{{count}} in this session, last: {{failure}}':
    '{{count}} in dieser Sitzung, zuletzt: {{failure}}',
  'another Mod was disabled or removed; restart to run the rest':
    'ein anderer Mod wurde deaktiviert oder entfernt; Neustart, um die übrigen auszuführen',
  'Command:': 'Befehl:',
  'Working Directory:': 'Arbeitsverzeichnis:',
  'No server selected': 'Kein Server ausgewählt',
  'Error:': 'Fehler:',
  tool: 'Tool',
  tools: 'Tools',
  resource: 'Ressource',
  resources: 'Ressourcen',
  connected: 'verbunden',
  connecting: 'wird verbunden',
  disconnected: 'getrennt',
  'needs authentication': 'Authentifizierung erforderlich',
  error: 'Fehler',

  // MCP Server List
  'User MCPs': 'Benutzer-MCPs',
  'Project MCPs': 'Projekt-MCPs',
  'Extension MCPs': 'Erweiterungs-MCPs',
  server: 'Server',
  servers: 'Server',
  'Add MCP servers to your settings to get started.':
    'Fügen Sie MCP-Server zu Ihren Einstellungen hinzu, um zu beginnen.',
  'Run qwen --debug to see error logs':
    'Führen Sie qwen --debug aus, um Fehlerprotokolle anzuzeigen',

  // MCP OAuth Authentication
  'OAuth Authentication': 'OAuth-Authentifizierung',
  'Authenticating... Please complete the login in your browser.':
    'Authentifizierung läuft... Bitte schließen Sie die Anmeldung in Ihrem Browser ab.',
  // MCP Tool List
  'No tools available for this server.':
    'Keine Tools für diesen Server verfügbar.',
  destructive: 'destruktiv',
  'read-only': 'schreibgeschützt',
  'open-world': 'extern',
  idempotent: 'idempotent',
  'Tools for {{serverName}}': 'Tools für {{serverName}}',
  '{{current}}/{{total}}': '{{current}}/{{total}}',

  // MCP Tool Detail
  required: 'erforderlich',
  Parameters: 'Parameter',
  'No tool selected': 'Kein Tool ausgewählt',
  Server: 'Server',
  'No resources available for this server.':
    'Für diesen Server sind keine Ressourcen verfügbar.',
  'Resources for {{serverName}}': 'Ressourcen für {{serverName}}',
  'No resource selected': 'Keine Ressource ausgewählt',
  'Resource Detail': 'Ressourcendetails',
  'URI:': 'URI:',
  'MIME Type:': 'MIME-Typ:',
  'Size:': 'Größe:',
  '{{count}} bytes': '{{count}} Byte',
  'Reference in chat': 'Im Chat referenzieren',
  'MCP server': 'MCP-Server',
  'MCP resource server': 'MCP-Ressourcenserver',

  // Invalid tool related translations
  '{{count}} invalid tools': '{{count}} ungültige Tools',
  invalid: 'ungültig',
  'invalid: {{reason}}': 'ungültig: {{reason}}',
  'missing name': 'Name fehlt',
  'missing description': 'Beschreibung fehlt',
  '(unnamed)': '(unbenannt)',
  'Warning: This tool cannot be called by the LLM':
    'Warnung: Dieses Tool kann nicht vom LLM aufgerufen werden',
  Reason: 'Grund',
  'Tools must have both name and description to be used by the LLM.':
    'Tools müssen sowohl einen Namen als auch eine Beschreibung haben, um vom LLM verwendet zu werden.',
  'Modify in progress:': 'Änderung in Bearbeitung:',
  'Save and close external editor to continue':
    'Speichern und externen Editor schließen, um fortzufahren',
  'Apply this change?': 'Diese Änderung anwenden?',
  'Yes, allow always': 'Ja, immer erlauben',
  'Modify with external editor': 'Mit externem Editor bearbeiten',
  'No, suggest changes (esc)': 'Nein, Änderungen vorschlagen (Esc)',
  "Allow execution of: '{{command}}'?":
    "Ausführung erlauben von: '{{command}}'?",
  'Always allow in this project': 'In diesem Projekt immer erlauben',
  'Always allow {{action}} in this project':
    '{{action}} in diesem Projekt immer erlauben',
  'Always allow for this user': 'Für dieses Benutzerkonto immer erlauben',
  'Always allow {{action}} for this user':
    '{{action}} für dieses Benutzerkonto immer erlauben',
  'Yes, restore previous mode ({{mode}})':
    'Ja, vorherigen Modus wiederherstellen ({{mode}})',
  'Yes, and auto-accept edits': 'Ja, und Änderungen automatisch akzeptieren',
  'Yes, and manually approve edits': 'Ja, und Änderungen manuell genehmigen',
  'No, keep planning (esc)': 'Nein, weiter planen (Esc)',
  'URLs to fetch:': 'Abzurufende URLs:',
  'MCP Server: {{server}}': 'MCP-Server: {{server}}',
  'Tool: {{tool}}': 'Tool: {{tool}}',
  'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?':
    'Ausführung von MCP-Tool "{{tool}}" von MCP-Server "{{server}}" erlauben?',
  // ============================================================================
  // Dialogs - Shell Confirmation
  // ============================================================================
  'Shell Command Execution': 'Shell-Befehlsausführung',
  'A custom command wants to run the following shell commands:':
    'Ein benutzerdefinierter Befehl möchte folgende Shell-Befehle ausführen:',
  // ============================================================================
  // Dialogs - Welcome Back
  // ============================================================================
  'Current Plan:': 'Aktueller Plan:',
  'Progress: {{done}}/{{total}} tasks completed':
    'Fortschritt: {{done}}/{{total}} Aufgaben abgeschlossen',
  ', {{inProgress}} in progress': ', {{inProgress}} in Bearbeitung',
  'Pending Tasks:': 'Ausstehende Aufgaben:',
  'What would you like to do?': 'Was möchten Sie tun?',
  'Choose how to proceed with your session:':
    'Wählen Sie, wie Sie mit Ihrer Sitzung fortfahren möchten:',
  'Start new chat session': 'Neue Chat-Sitzung starten',
  'Continue previous conversation': 'Vorheriges Gespräch fortsetzen',
  'Welcome back! (Last updated: {{timeAgo}})':
    'Willkommen zurück! (Zuletzt aktualisiert: {{timeAgo}})',
  'Overall Goal:': 'Gesamtziel:',
  'Connect a Provider': 'Anbieter verbinden',
  'You must connect a provider to proceed. Press Ctrl+C again to exit.':
    'Sie müssen einen Anbieter verbinden, um fortzufahren. Drücken Sie erneut Ctrl+C zum Beenden.',
  'Terms of Services and Privacy Notice':
    'Nutzungsbedingungen und Datenschutzhinweis',
  'Qwen OAuth': 'Qwen OAuth',
  'Discontinued — switch to Coding Plan or API Key':
    'Eingestellt — wechseln Sie zu Coding Plan oder API Key',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select Coding Plan or API Key instead.':
    'Das kostenlose Qwen OAuth-Kontingent wurde am 2026-04-15 eingestellt. Bitte wählen Sie Coding Plan oder API Key.',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.':
    'Das kostenlose Qwen OAuth-Kontingent wurde am 2026-04-15 eingestellt. Bitte wählen Sie ein Modell eines anderen Anbieters oder führen Sie /auth aus, um zu wechseln.',
  '\n⚠ Qwen OAuth free tier was discontinued on 2026-04-15. Please select another option.\n':
    '\n⚠ Das kostenlose Qwen OAuth-Kontingent wurde am 2026-04-15 eingestellt. Bitte wählen Sie eine andere Option.\n',
  'Paid \u00B7 Up to 6,000 requests/5 hrs \u00B7 All Alibaba Cloud Coding Plan Models':
    'Kostenpflichtig · Bis zu 6.000 Anfragen/5 Std. · Alle Modelle des Alibaba Cloud Coding Plan',
  'For teams · Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    'Für Teams · Kostenpflichtig · Bis zu 6.000 Anfragen/5 Std. · Alle Modelle des Alibaba Cloud Coding Plan',
  'For individual developers · Pay per model call · 5-hour/weekly quotas':
    'Für Einzelpersonen · Abrechnung pro Modellaufruf · 5-Stunden-/Wochenkontingente',
  Subscribe: 'Abonnieren',
  'Paid subscription plans from Alibaba Cloud ModelStudio':
    'Kostenpflichtige Abonnements von Alibaba Cloud ModelStudio',
  'Select Subscription Plan': 'Abonnement auswählen',
  'Alibaba Cloud Coding Plan': 'Alibaba Cloud Coding Plan',
  'Alibaba Cloud Token Plan': 'Alibaba Cloud Token Plan',
  'Pay-as-you-go tokens · Configure ModelStudio standard API key':
    'Token nach Verbrauch · Standard API Key für ModelStudio konfigurieren',
  'For individuals · Pay-as-you-go tokens · Dedicated Token Plan endpoint':
    'Für Einzelpersonen · Token nach Verbrauch · Eigener Token-Plan-Endpunkt',
  'For teams/companies · Credits deducted by token usage · Dedicated API key and base URL':
    'Für Teams/Unternehmen · Guthaben wird nach Token-Verbrauch abgezogen · Eigener API Key und eigene Base URL',
  'Token Plan documentation': 'Dokumentation zum Token Plan',
  'Bring your own API key': 'Eigenen API Key verwenden',
  'Browser-based authentication with third-party providers (e.g. OpenRouter, ModelScope)':
    'Browserbasierte Authentifizierung mit externen Anbietern (z. B. OpenRouter, ModelScope)',
  'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.':
    'Authentifizierung ist auf {{enforcedType}} festgelegt, aber Sie verwenden derzeit {{currentType}}.',
  'Qwen Subscription': 'Qwen-Abonnement',
  'Qwen Account with Subscription': 'Qwen-Konto mit Abonnement',
  'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai':
    'Qwen Code + Agent mit dem Plus- oder Pro-Plan auf chat.qwen.ai freischalten',
  'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.':
    'chat.qwen.ai wird im Browser geöffnet… Melden Sie sich dort an, um Qwen Code zu verbinden.',
  "If the browser didn't open, visit:":
    'Falls sich der Browser nicht geöffnet hat, besuchen Sie:',
  'Waiting for sign-in…': 'Warten auf Anmeldung…',
  'c to copy link · Esc to cancel':
    'c zum Kopieren des Links · Esc zum Abbrechen',
  'Authentication timed out. Please try again or select a different authentication method.':
    'Zeitüberschreitung bei der Authentifizierung. Bitte erneut versuchen oder eine andere Authentifizierungsmethode auswählen.',
  'Signed in as {{email}}': 'Angemeldet als {{email}}',
  'Signed in successfully · {{email}}': 'Erfolgreich angemeldet · {{email}}',
  'Current plan: Qwen {{plan}}. Qwen Code is ready.':
    'Aktueller Plan: Qwen {{plan}}. Qwen Code ist bereit.',
  'Model: {{model}}. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.':
    'Modell: {{model}}. Mit /upgrade den Plan erweitern, mit /usage den Verbrauch anzeigen, mit /model das Modell wechseln oder mit /effort die Denkintensität ändern.',
  'Common commands: /usage   /upgrade   /model   /effort   /status   /logout':
    'Häufige Befehle: /usage   /upgrade   /model   /effort   /status   /logout',
  'Signed in as {{email}} (Qwen {{plan}})':
    'Angemeldet als {{email}} (Qwen {{plan}})',
  'Qwen {{plan}} is active · usage is included with your plan':
    'Qwen {{plan}} ist aktiv · Nutzung ist im Plan enthalten',
  'Model: {{model}}': 'Modell: {{model}}',
  'Qwen Code is included with Qwen Plus and Pro':
    'Qwen Code ist in Qwen Plus und Pro enthalten',
  "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.":
    'Sie sind mit einem {{plan}}-Konto angemeldet, das Qwen Code nicht enthält. Wählen Sie im Browser Plus oder Pro; dieses Terminal fährt nach dem Abschluss des Abonnements automatisch fort.',
  'Waiting for your subscription to become active…':
    'Warten auf Aktivierung des Abonnements…',
  'Your Qwen session has expired. Run /auth to sign in again.':
    'Ihre Qwen-Sitzung ist abgelaufen. Führen Sie /auth aus, um sich erneut anzumelden.',
  'Your login credentials are no longer valid. Run /auth to sign in again.':
    'Ihre Anmeldedaten sind nicht mehr gültig. Führen Sie /auth aus, um sich erneut anzumelden.',
  'Checking your subscription…': 'Abonnement wird geprüft…',
  'Retry Connection': 'Verbindung erneut versuchen',
  'View Plans': 'Pläne anzeigen',
  'Opens the Qwen Code plans page in your browser':
    'Öffnet die Seite mit den Qwen-Code-Plänen im Browser',
  'Switch Provider': 'Anbieter wechseln',
  'Use another account': 'Anderes Konto verwenden',
  'Choose another model provider': 'Anderen Modellanbieter auswählen',
  'Sign out': 'Abmelden',
  'Enter to select, ↑↓ to navigate · Esc to close':
    'Enter zum Auswählen, ↑↓ zum Navigieren · Esc zum Schließen',
  'Qwen OAuth Authentication': 'Qwen OAuth-Authentifizierung',
  'Please visit this URL to authorize:':
    'Bitte besuchen Sie diese URL zur Autorisierung:',
  'Waiting for authorization': 'Warten auf Autorisierung',
  'Time remaining:': 'Verbleibende Zeit:',
  'Qwen OAuth Authentication Timeout':
    'Qwen OAuth-Authentifizierung abgelaufen',
  'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.':
    'OAuth-Token abgelaufen (über {{seconds}} Sekunden). Bitte wählen Sie erneut eine Authentifizierungsmethode.',
  'Press any key to return to authentication type selection.':
    'Drücken Sie eine beliebige Taste, um zur Authentifizierungstypauswahl zurückzukehren.',
  'Waiting for Qwen OAuth authentication...':
    'Warten auf Qwen OAuth-Authentifizierung...',
  'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.':
    'API Key für OpenAI-kompatible Authentifizierung fehlt. Setzen Sie settings.security.auth.apiKey oder die Umgebungsvariable {{envKeyHint}}.',
  '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.':
    'Umgebungsvariable {{envKeyHint}} wurde nicht gefunden. Bitte legen Sie sie in Ihrer .env-Datei oder den Systemumgebungsvariablen fest.',
  '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.':
    'Umgebungsvariable {{envKeyHint}} wurde nicht gefunden (oder setzen Sie settings.security.auth.apiKey). Bitte legen Sie sie in Ihrer .env-Datei oder den Systemumgebungsvariablen fest.',
  'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.':
    'API Key für OpenAI-kompatible Authentifizierung fehlt. Setzen Sie die Umgebungsvariable {{envKeyHint}}.',
  'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.':
    'Beim Anthropic-Anbieter fehlt die erforderliche baseUrl in modelProviders[].baseUrl.',
  'ANTHROPIC_BASE_URL environment variable not found.':
    'Umgebungsvariable ANTHROPIC_BASE_URL wurde nicht gefunden.',
  'Invalid auth method selected.':
    'Ungültige Authentifizierungsmethode ausgewählt.',
  'Failed to authenticate. Message: {{message}}':
    'Authentifizierung fehlgeschlagen. Meldung: {{message}}',
  'Authenticated successfully with {{authType}} credentials.':
    'Erfolgreich mit {{authType}}-Anmeldedaten authentifiziert.',
  'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}':
    'Ungültiger QWEN_DEFAULT_AUTH_TYPE-Wert: "{{value}}". Gültige Werte sind: {{validValues}}',
  // ============================================================================
  // Dialogs - Model
  // ============================================================================
  'Select Model': 'Modell auswählen',
  ' (this project)': ' (dieses Projekt)',
  ' (global)': ' (global)',
  'API Key': 'API Key',
  '(default)': '(Standard)',
  '(not set)': '(nicht gesetzt)',
  Modality: 'Modalität',
  'Context Window': 'Kontextfenster',
  text: 'Text',
  'text-only': 'nur Text',
  image: 'Bild',
  pdf: 'PDF',
  audio: 'Audio',
  video: 'Video',
  'not set': 'nicht gesetzt',
  'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.':
    'Aktuelles Spracherkennungsmodell: {{voiceModel}}\nMit "/model --voice <model-id>" das Spracherkennungsmodell festlegen.',
  'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.':
    'Aktuelles Vision-Modell: {{visionModel}}\nMit "/model --vision <model-id>" das Vision-Bridge-Modell festlegen.',
  'Set the vision bridge timeout in seconds (use with --vision)':
    'Zeitlimit der Vision-Bridge in Sekunden festlegen (zusammen mit --vision verwenden)',
  '--timeout can only be used with --vision.':
    '--timeout kann nur zusammen mit --vision verwendet werden.',
  'Invalid --timeout value "{{value}}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.':
    'Ungültiger --timeout-Wert "{{value}}". Verwenden Sie eine positive ganze Zahl in Sekunden, z. B. 60, 60s oder 90000ms.',
  'Vision bridge timeout: {{timeout}}':
    'Zeitlimit der Vision-Bridge: {{timeout}}',
  'Saved vision bridge timeout {{timeout}}{{scope}}. A higher-priority setting keeps the effective timeout at {{effectiveTimeout}}.':
    'Zeitlimit der Vision-Bridge {{timeout}}{{scope}} gespeichert. Durch eine Einstellung mit höherer Priorität gilt weiterhin das Zeitlimit {{effectiveTimeout}}.',
  'Vision bridge timeout: {{timeout}}\nUse "/model --vision --timeout <seconds>" to change it.':
    'Zeitlimit der Vision-Bridge: {{timeout}}\nMit "/model --vision --timeout <seconds>" ändern.',
  '{{timeout}} (default)': '{{timeout}} (Standard)',
  'Current image model: {{imageModel}}\nUse "/model --image <model-id>" to set the image generation model.':
    'Aktuelles Bildmodell: {{imageModel}}\nMit "/model --image <model-id>" das Bildgenerierungsmodell festlegen.',
  "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.":
    "Das Spracherkennungsmodell '{{modelName}}' ist nicht eindeutig. Konfigurieren Sie eine eindeutige Modell-ID, bevor Sie /model --voice verwenden.",
  "Image model '{{modelName}}' matches multiple configured endpoints. Run /model --image without an argument and choose the exact endpoint.":
    "Das Bildmodell '{{modelName}}' passt zu mehreren konfigurierten Endpunkten. Führen Sie /model --image ohne Argument aus und wählen Sie den genauen Endpunkt.",
  "Image model '{{modelName}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "Für das Bildmodell '{{modelName}}' müssen eine gültige HTTPS-baseUrl und eine Umgebungsvariable für die Zugangsdaten angegeben sein.",
  "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "Für '{{model}}' müssen eine gültige HTTPS-baseUrl und eine Umgebungsvariable für die Zugangsdaten angegeben sein.",
  none: 'keine',
  unknown: 'unbekannt',
  // ============================================================================
  // Dialogs - Permissions
  // ============================================================================
  'Manage folder trust settings': 'Ordnervertrauenseinstellungen verwalten',
  'Manage permission rules': 'Berechtigungsregeln verwalten',
  Allow: 'Erlauben',
  Ask: 'Fragen',
  Deny: 'Verweigern',
  Workspace: 'Arbeitsbereich',
  "Qwen Code won't ask before using allowed tools.":
    'Qwen Code fragt nicht, bevor erlaubte Tools verwendet werden.',
  'Qwen Code will ask before using these tools.':
    'Qwen Code fragt, bevor diese Tools verwendet werden.',
  'Qwen Code is not allowed to use denied tools.':
    'Qwen Code darf verweigerte Tools nicht verwenden.',
  'Manage trusted directories for this workspace.':
    'Vertrauenswürdige Verzeichnisse für diesen Arbeitsbereich verwalten.',
  'Any use of the {{tool}} tool': 'Jede Verwendung des {{tool}}-Tools',
  "{{tool}} commands matching '{{pattern}}'":
    "{{tool}}-Befehle, die '{{pattern}}' entsprechen",
  'From user settings': 'Aus Benutzereinstellungen',
  'From project settings': 'Aus Projekteinstellungen',
  'From session': 'Aus Sitzung',
  'Project settings': 'Projekteinstellungen',
  'Checked in at .qwen/settings.json': 'Eingecheckt in .qwen/settings.json',
  'User settings': 'Benutzereinstellungen',
  'Saved in at ~/.qwen/settings.json': 'Gespeichert in ~/.qwen/settings.json',
  'Add a new rule…': 'Neue Regel hinzufügen…',
  'Add {{type}} permission rule': '{{type}}-Berechtigungsregel hinzufügen',
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    'Berechtigungsregeln bestehen aus einem Tool-Namen, optional gefolgt von einem Bezeichner in Klammern.',
  'e.g.,': 'z. B.',
  or: 'oder',
  'Enter permission rule…': 'Berechtigungsregel eingeben…',
  'Enter to submit · Esc to cancel': 'Enter zum Absenden · Esc zum Abbrechen',
  'Where should this rule be saved?': 'Wo soll diese Regel gespeichert werden?',
  'Enter to confirm · Esc to cancel':
    'Enter zum Bestätigen · Esc zum Abbrechen',
  'Delete {{type}} rule?': '{{type}}-Regel löschen?',
  'Are you sure you want to delete this permission rule?':
    'Sind Sie sicher, dass Sie diese Berechtigungsregel löschen möchten?',
  'Permissions:': 'Berechtigungen:',
  '(←/→ or tab to cycle)': '(←/→ oder Tab zum Wechseln)',
  'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel':
    '↑↓ navigieren · Enter auswählen · Tippen suchen · Esc abbrechen',
  'Search…': 'Suche…',
  // Workspace directory management
  'Add directory…': 'Verzeichnis hinzufügen…',
  'Add directory to workspace': 'Verzeichnis zum Arbeitsbereich hinzufügen',
  'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.':
    'Qwen Code kann Dateien im Arbeitsbereich lesen und bearbeiten, wenn das automatische Akzeptieren von Änderungen aktiviert ist.',
  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    'Qwen Code kann Dateien in diesem Verzeichnis lesen und bearbeiten, wenn das automatische Akzeptieren von Änderungen aktiviert ist.',
  'Enter the path to the directory:': 'Pfad zum Verzeichnis eingeben:',
  'Enter directory path…': 'Verzeichnispfad eingeben…',
  'Tab to complete · Enter to add · Esc to cancel':
    'Tab zum Vervollständigen · Enter zum Hinzufügen · Esc zum Abbrechen',
  'Remove directory?': 'Verzeichnis entfernen?',
  'Are you sure you want to remove this directory from the workspace?':
    'Möchten Sie dieses Verzeichnis wirklich aus dem Arbeitsbereich entfernen?',
  '  (Original working directory)': '  (Ursprüngliches Arbeitsverzeichnis)',
  '  (from settings)': '  (aus Einstellungen)',
  'Directory does not exist.': 'Verzeichnis existiert nicht.',
  'Path is not a directory.': 'Pfad ist kein Verzeichnis.',
  'This directory is already in the workspace.':
    'Dieses Verzeichnis ist bereits im Arbeitsbereich.',
  'Already covered by existing directory: {{dir}}':
    'Bereits durch vorhandenes Verzeichnis abgedeckt: {{dir}}',

  // ============================================================================
  // Status Bar
  // ============================================================================
  'Using:': 'Verwendet:',
  '{{count}} open file': '{{count}} geöffnete Datei',
  '{{count}} open files': '{{count}} geöffnete Dateien',
  '(ctrl+g to view)': '(Ctrl+G zum Anzeigen)',
  '{{count}} {{name}} file': '{{count}} {{name}}-Datei',
  '{{count}} {{name}} files': '{{count}} {{name}}-Dateien',
  '{{count}} MCP server': '{{count}} MCP-Server',
  '{{count}} MCP servers': '{{count}} MCP-Server',
  '{{count}} Blocked': '{{count}} blockiert',
  '(ctrl+t to view)': '(Ctrl+T zum Anzeigen)',
  '(ctrl+t to toggle)': '(Ctrl+T zum Umschalten)',
  'Press Ctrl+C again to exit.': 'Drücken Sie erneut Ctrl+C zum Beenden.',
  'Press Ctrl+D again to exit.': 'Drücken Sie erneut Ctrl+D zum Beenden.',
  'Press Esc again to clear.': 'Drücken Sie erneut Esc zum Löschen.',
  'Ctrl+Q to queue · ↑ to edit queued messages':
    'Ctrl+Q zum Einreihen · ↑ zum Bearbeiten eingereihter Nachrichten',
  'Enter to steer · Ctrl+Q to queue':
    'Enter zum Steuern · Ctrl+Q zum Einreihen',
  '{{count}} queued': '{{count}} in Warteschlange',
  'Queue message for the next turn':
    'Nachricht für die nächste Runde einreihen',

  // ============================================================================
  // MCP Status
  // ============================================================================
  'No MCP servers configured.': 'Keine MCP-Server konfiguriert.',
  '◌ MCP servers are starting up ({{count}} initializing)...':
    '◌ MCP-Server werden gestartet ({{count}} werden initialisiert)...',
  'Note: First startup may take longer. Tool availability will update automatically.':
    'Hinweis: Der erste Start kann länger dauern. Die Verfügbarkeit der Tools wird automatisch aktualisiert.',
  'Configured MCP servers:': 'Konfigurierte MCP-Server:',
  Ready: 'Bereit',
  'Starting... (first startup may take longer)':
    'Wird gestartet... (erster Start kann länger dauern)',
  Disconnected: 'Getrennt',
  '{{count}} tool': '{{count}} Tool',
  '{{count}} tools': '{{count}} Tools',
  '{{count}} prompt': '{{count}} Prompt',
  '{{count}} prompts': '{{count}} Prompts',
  '(from {{extensionName}})': '(aus {{extensionName}})',
  OAuth: 'OAuth',
  'OAuth expired': 'OAuth abgelaufen',
  'OAuth not authenticated': 'OAuth nicht authentifiziert',
  'tools and prompts will appear when ready':
    'Tools und Prompts werden angezeigt, sobald sie bereit sind',
  '{{count}} tools cached': '{{count}} Tools zwischengespeichert',
  'Tools:': 'Tools:',
  'Parameters:': 'Parameter:',
  Blocked: 'Blockiert',
  '★ Tips:': '★ Tipps:',
  Use: 'Verwenden Sie',
  'to show server and tool descriptions':
    'um Server- und Tool-Beschreibungen anzuzeigen',
  'to show tool parameter schemas':
    'um die Parameterschemas der Tools anzuzeigen',
  'to hide descriptions': 'um Beschreibungen auszublenden',
  'to authenticate with OAuth-enabled servers':
    'um sich bei OAuth-fähigen Servern zu authentifizieren',
  Press: 'Drücken Sie',
  'to toggle tool descriptions on/off':
    'um Tool-Beschreibungen ein-/auszuschalten',
  "Starting OAuth authentication for MCP server '{{name}}'...":
    "OAuth-Authentifizierung für MCP-Server '{{name}}' wird gestartet...",
  // ============================================================================
  // Startup Tips
  // ============================================================================

  // ============================================================================
  // Exit Screen / Stats
  // ============================================================================
  'Agent powering down. Goodbye!': 'Agent wird beendet. Auf Wiedersehen!',
  'To continue this session, run': 'Zum Fortsetzen dieser Sitzung ausführen:',
  'Interaction Summary': 'Interaktionszusammenfassung',
  'Session ID:': 'Sitzungs-ID:',
  'Tool Calls:': 'Tool-Aufrufe:',
  'Success Rate:': 'Erfolgsrate:',
  'User Agreement:': 'Zustimmung:',
  reviewed: 'überprüft',
  'Code Changes:': 'Codeänderungen:',
  Performance: 'Leistung',
  'Generation Metrics': 'Generierungsmetriken',
  'Latest Request': 'Letzte Anfrage',
  'Generation Time': 'Generierungszeit',
  'Average TTFT': 'Durchschnittliche TTFT',
  'Session TPS': 'Sitzungs-TPS',
  'Wall Time:': 'Gesamtzeit:',
  'Agent Active:': 'Agent aktiv:',
  'API Time:': 'API-Zeit:',
  'Tool Time:': 'Tool-Zeit:',
  'Session Stats': 'Sitzungsstatistiken',
  'Model Usage': 'Modellnutzung',
  Reqs: 'Anfragen',
  'Input Tokens': 'Eingabe-Token',
  'Output Tokens': 'Ausgabe-Token',
  'Output (incl. Reasoning)': 'Ausgabe (inkl. Reasoning)',
  'Savings Highlight:': 'Einsparungen:',
  'of input tokens were served from the cache, reducing costs.':
    'der Eingabe-Token kamen aus dem Cache und senkten die Kosten.',
  'Tip: For a full token breakdown, run `/stats model`.':
    'Tipp: Für eine vollständige Token-Aufschlüsselung führen Sie `/stats model` aus.',
  'Model Stats For Nerds': 'Modellstatistiken für Nerds',
  'Tool Stats For Nerds': 'Tool-Statistiken für Nerds',
  Metric: 'Metrik',
  API: 'API',
  Requests: 'Anfragen',
  Errors: 'Fehler',
  'Avg Latency': 'Durchschn. Latenz',
  Tokens: 'Token',
  Total: 'Gesamt',
  Cached: 'Cache',
  Thoughts: 'Gedanken',
  Output: 'Ausgabe',
  'No API calls have been made in this session.':
    'In dieser Sitzung wurden keine API-Aufrufe gemacht.',
  'Tool Name': 'Tool-Name',
  Calls: 'Aufrufe',
  'Success Rate': 'Erfolgsrate',
  'Avg Duration': 'Durchschn. Dauer',
  'User Decision Summary': 'Zusammenfassung der Entscheidungen',
  'Total Reviewed Suggestions:': 'Geprüfte Vorschläge insgesamt:',
  ' » Accepted:': ' » Akzeptiert:',
  ' » Rejected:': ' » Abgelehnt:',
  ' » Modified:': ' » Geändert:',
  ' Overall Agreement Rate:': ' Gesamtzustimmungsrate:',
  'No tool calls have been made in this session.':
    'In dieser Sitzung wurden keine Tool-Aufrufe gemacht.',
  'Session start time is unavailable, cannot calculate stats.':
    'Sitzungsstartzeit nicht verfügbar, Statistiken können nicht berechnet werden.',
  Activity: 'Aktivität',
  Efficiency: 'Effizienz',
  Today: 'Heute',
  'Token Trend': 'Token-Trend',
  'Cache Hit Rate': 'Cache-Trefferquote',
  'Tool Success': 'Tool-Erfolgsrate',
  'Tool Leaderboard': 'Tool-Rangliste',
  Time: 'Zeit',
  Success: 'Erfolg',
  Cache: 'Cache',
  Latency: 'Latenz',
  'Code Impact': 'Code-Änderungen',
  'Failed to load stats. Press r to retry.':
    'Statistiken konnten nicht geladen werden. r drücken, um es erneut zu versuchen.',
  net: 'netto',
  streak: 'Serie',
  best: 'Rekord',

  // ============================================================================
  // Command Format Migration
  // ============================================================================
  'Command Format Migration': 'Befehlsformat-Migration',
  'Found {{count}} TOML command file:': '{{count}} TOML-Befehlsdatei gefunden:',
  'Found {{count}} TOML command files:':
    '{{count}} TOML-Befehlsdateien gefunden:',
  'Current tasks': 'Aktuelle Aufgaben',
  'Background tasks': 'Hintergrundaufgaben',
  'No tasks currently running': 'Derzeit laufen keine Aufgaben',
  'No entry to show.': 'Kein Eintrag zum Anzeigen.',
  'needs approval': 'wartet auf Genehmigung',
  'Large workflow': 'Großer Workflow',
  'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).':
    'Großer Workflow: {{agents}} Agenten eingeplant (Warnschwelle {{cap}}).',
  'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).':
    'Großer Workflow: ~{{tokens}} Ausgabe-Token erwartet (Warnschwelle {{cap}}).',
  'rejected — edit config to re-approve':
    'abgelehnt — Konfiguration bearbeiten, um erneut zu genehmigen',
  'Background agent needs approval': 'Hintergrund-Agent wartet auf Genehmigung',
  'from nested agent': 'von verschachteltem Agent',
  'Requested by {{agent}}': 'Angefordert von {{agent}}',
  '"{{agent}}" needs your approval. Send or clear your input to answer.':
    '"{{agent}}" benötigt Ihre Genehmigung. Senden oder löschen Sie Ihre Eingabe, um zu antworten.',
  'Approve or deny the request above':
    'Genehmigen oder lehnen Sie die obige Anfrage ab',
  Running: 'Läuft',
  Pausing: 'Wird pausiert',
  Paused: 'Pausiert',
  'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.':
    'Das Pausieren ist kooperativ; laufende Arbeiten werden möglicherweise abgeschlossen, bevor der Workflow pausiert ist. Ein Agentenaufruf, der auf eine Tool-Genehmigung wartet, hält den Lauf in diesem Zustand und zählt weiter gegen das Aktive-Zeit-Limit, bis die Genehmigung beantwortet wird.',
  'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.':
    'Pausiert: Es werden keine neuen Agenten gestartet; Skriptcode zwischen Agentenaufrufen läuft weiter. Drücken Sie p, um fortzufahren. /clear, /branch und ein Sitzungswechsel beenden pausierte Läufe.',
  'Pause/resume was rejected; the workflow state changed. Try again.':
    'Pausieren/Fortsetzen wurde abgelehnt; der Workflow-Status hat sich geändert. Bitte erneut versuchen.',
  'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.':
    'Tipp: Mit `/workflows p <runId>` oder Hintergrundaufgaben + p einen Lauf kooperativ pausieren/fortsetzen; `/workflows <runId>` zeigt Details.',
  Completed: 'Abgeschlossen',
  Failed: 'Fehlgeschlagen',
  Stopped: 'Gestoppt',
  Shell: 'Shell',
  Monitor: 'Monitor',
  Command: 'Befehl',
  Dream: 'Dream',
  '[dream] memory consolidation': '[dream] Speicher-Konsolidierung',
  '[dream] memory consolidation (reviewing {{count}} session)':
    '[dream] Speicher-Konsolidierung (prüft {{count}} Sitzung)',
  '[dream] memory consolidation (reviewing {{count}} sessions)':
    '[dream] Speicher-Konsolidierung (prüft {{count}} Sitzungen)',
  '{{count}} session': '{{count}} Sitzung',
  '{{count}} sessions': '{{count}} Sitzungen',
  '{{count}} topic': '{{count}} Thema',
  '{{count}} topics': '{{count}} Themen',
  '{{count}} tokens': '{{count}} Token',
  '{{count}} tool call': '{{count}} Tool-Aufruf',
  '{{count}} tool calls': '{{count}} Tool-Aufrufe',
  '{{count}} event': '{{count}} Ereignis',
  '{{count}} events': '{{count}} Ereignisse',
  '{{count}} dropped': '{{count}} verworfen',
  'pid {{pid}}': 'PID {{pid}}',
  'exit {{exitCode}}': 'Exit-Code {{exitCode}}',
  'Sessions reviewing': 'Sitzungen in Prüfung',
  Progress: 'Fortschritt',
  'Resume blocked': 'Fortsetzen blockiert',
  'Working dir': 'Arbeitsverzeichnis',
  'Output file': 'Ausgabedatei',
  'Topics touched ({{count}})': 'Bearbeitete Themen ({{count}})',
  '{{count}} more': '{{count}} weitere',
  '... and {{count}} more': '... und {{count}} weitere',
  'The TOML format is deprecated. Would you like to migrate them to Markdown format?':
    'Das TOML-Format ist veraltet. Möchten Sie sie ins Markdown-Format migrieren?',
  '(Backups will be created and original files will be preserved)':
    '(Backups werden erstellt und Originaldateien werden beibehalten)',

  // ============================================================================
  // Loading Phrases
  // ============================================================================
  'Waiting for user confirmation...': 'Warten auf Bestätigung...',
  // ============================================================================
  // Loading Phrases
  // ============================================================================

  // ============================================================================
  // Extension Settings Input
  // ============================================================================
  'Enter value...': 'Wert eingeben...',
  'Enter sensitive value...': 'Sensiblen Wert eingeben...',
  'Press Enter to submit, Escape to cancel':
    'Enter zum Absenden, Escape zum Abbrechen drücken',

  // ============================================================================
  // Command Migration Tool
  // ============================================================================
  'Markdown file already exists: {{filename}}':
    'Markdown-Datei existiert bereits: {{filename}}',
  'TOML Command Format Deprecation Notice':
    'Hinweis: TOML-Befehlsformat ist veraltet',
  'Found {{count}} command file(s) in TOML format:':
    '{{count}} Befehlsdatei(en) im TOML-Format gefunden:',
  'The TOML format for commands is being deprecated in favor of Markdown format.':
    'Das TOML-Format für Befehle wird zugunsten des Markdown-Formats eingestellt.',
  'Markdown format is more readable and easier to edit.':
    'Das Markdown-Format ist lesbarer und einfacher zu bearbeiten.',
  'You can migrate these files automatically using:':
    'Sie können diese Dateien automatisch migrieren mit:',
  'Or manually convert each file:': 'Oder jede Datei manuell konvertieren:',
  'TOML: prompt = "..." / description = "..."':
    'TOML: prompt = "..." / description = "..."',
  'Markdown: YAML frontmatter + content': 'Markdown: YAML-Frontmatter + Inhalt',
  'The migration tool will:': 'Das Migrationstool führt folgende Schritte aus:',
  'Convert TOML files to Markdown': 'TOML-Dateien in Markdown konvertieren',
  'Create backups of original files':
    'Sicherungen der Originaldateien erstellen',
  'Preserve all command functionality': 'Alle Befehlsfunktionen beibehalten',
  'TOML format will continue to work for now, but migration is recommended.':
    'Das TOML-Format funktioniert vorerst weiter, aber eine Migration wird empfohlen.',

  // ============================================================================
  // Extensions - Explore Command
  // ============================================================================
  'Open extensions page in your browser': 'Erweiterungsseite im Browser öffnen',
  'Unknown extensions source: {{source}}.':
    'Unbekannte Erweiterungsquelle: {{source}}.',
  'Would open extensions page in your browser: {{url}} (skipped in test environment)':
    'Würde Erweiterungsseite im Browser öffnen: {{url}} (übersprungen in Testumgebung)',
  'View available extensions at {{url}}':
    'Verfügbare Erweiterungen ansehen unter {{url}}',
  'Opening extensions page in your browser: {{url}}':
    'Erweiterungsseite wird im Browser geöffnet: {{url}}',
  'Failed to open browser. Check out the extensions gallery at {{url}}':
    'Browser konnte nicht geöffnet werden. Besuchen Sie die Erweiterungsgalerie unter {{url}}',
  'Use /compress when the conversation gets long to summarize history and free up context.':
    'Verwenden Sie /compress, wenn die Unterhaltung lang wird, um den Verlauf zusammenzufassen und Kontext freizugeben.',
  'Start a fresh idea with /clear or /new; the previous session stays available in history.':
    'Starten Sie eine neue Idee mit /clear oder /new; die vorherige Sitzung bleibt im Verlauf verfügbar.',
  'Use /bug to submit issues to the maintainers when something goes off.':
    'Verwenden Sie /bug, um dem Projektteam Probleme zu melden, wenn etwas schiefgeht.',
  'Switch auth type quickly with /auth.':
    'Wechseln Sie den Authentifizierungstyp schnell mit /auth.',
  'You can run any shell commands from Qwen Code using ! (e.g. !ls).':
    'Sie können beliebige Shell-Befehle in Qwen Code mit ! ausführen (z. B. !ls).',
  'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.':
    'Geben Sie / ein, um das Befehlsmenü zu öffnen; Tab vervollständigt Slash-Befehle und gespeicherte Prompts.',
  'You can resume a previous conversation by running qwen --continue or qwen --resume.':
    'Sie können eine frühere Unterhaltung mit qwen --continue oder qwen --resume fortsetzen.',
  'You can switch permission mode quickly with Shift+Tab or /approval-mode.':
    'Sie können den Berechtigungsmodus schnell mit Shift+Tab oder /approval-mode wechseln.',
  'You can switch permission mode quickly with Tab or /approval-mode.':
    'Sie können den Berechtigungsmodus schnell mit Tab oder /approval-mode wechseln.',
  'Try /insight to generate personalized insights from your chat history.':
    'Probieren Sie /insight, um personalisierte Erkenntnisse aus Ihrem Chatverlauf zu erstellen.',
  'Add a QWEN.md file to give Qwen Code persistent project context.':
    'Fügen Sie eine QWEN.md-Datei hinzu, um Qwen Code dauerhaften Projektkontext zu geben.',
  'Use /btw to ask a quick side question without disrupting the conversation.':
    'Verwenden Sie /btw, um eine kurze Nebenfrage zu stellen, ohne die Unterhaltung zu unterbrechen.',
  'Context is almost full! Run /compress now or start /new to continue.':
    'Der Kontext ist fast voll! Führen Sie jetzt /compress aus oder starten Sie /new, um fortzufahren.',
  'Context is getting full. Use /compress to free up space.':
    'Der Kontext füllt sich. Verwenden Sie /compress, um Platz freizugeben.',
  'Long conversation? /compress summarizes history to free context.':
    'Lange Unterhaltung? /compress fasst den Verlauf zusammen, um Kontext freizugeben.',

  // ============================================================================
  // Custom API Key Configuration
  // ============================================================================
  'You can configure your API key and models in settings.json':
    'Sie können Ihren API Key und Modelle in settings.json konfigurieren',
  'Refer to the documentation for setup instructions':
    'Einrichtungsanweisungen finden Sie in der Dokumentation',

  // ============================================================================
  // Coding Plan Authentication
  // ============================================================================
  'API key cannot be empty.': 'API Key darf nicht leer sein.',
  'You can get your Coding Plan API key here':
    'Sie können Ihren Coding Plan API Key hier erhalten',
  'You can get your Token Plan API key here':
    'Hier erhalten Sie Ihren Token Plan API Key',
  'API key is stored in settings.env. You can migrate it to a .env file for better security.':
    'Der API Key wird in settings.env gespeichert. Für mehr Sicherheit können Sie ihn in eine .env-Datei verschieben.',
  'New model configurations are available for Alibaba Cloud Coding Plan. Update now?':
    'Für Alibaba Cloud Coding Plan sind neue Modellkonfigurationen verfügbar. Jetzt aktualisieren?',
  'Coding Plan configuration updated successfully. New models are now available.':
    'Coding Plan-Konfiguration erfolgreich aktualisiert. Neue Modelle sind jetzt verfügbar.',
  'Coding Plan API key not found. Please re-authenticate with Coding Plan.':
    'Coding Plan API Key nicht gefunden. Bitte erneut mit Coding Plan authentifizieren.',
  'Failed to update Coding Plan configuration: {{message}}':
    'Fehler beim Aktualisieren der Coding Plan-Konfiguration: {{message}}',

  // ============================================================================
  // Auth Dialog - View Titles and Labels
  // ============================================================================
  'Coding Plan': 'Coding Plan',
  QwenCloud: 'QwenCloud',
  'QwenCloud · Access Method': 'QwenCloud · Zugriffsmethode',
  'Official recommended setup: Token Plan or Standard API Key':
    'Offiziell empfohlene Einrichtung: Token Plan oder Standard API Key',
  'Pay-as-you-go · Connect with an existing platform API key':
    'Abrechnung nach Verbrauch · Mit vorhandenem API Key der Plattform verbinden',
  'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)':
    'Abonnement mit monatlichem Guthabenkontingent · Eigener Endpunkt (Personal- und Team-Edition)',
  'China — 千问AI平台': 'China — 千问AI平台',
  'International — QwenCloud': 'International — QwenCloud',
  Platform: 'Plattform',
  Custom: 'Benutzerdefiniert',
  'Select Region for Coding Plan': 'Region für Coding Plan auswählen',
  'Choose based on where your account is registered':
    'Wählen Sie basierend auf dem Registrierungsort Ihres Kontos',
  'Enter Coding Plan API Key': 'Coding Plan API Key eingeben',
  'Enter Token Plan API Key': 'Token Plan API Key eingeben',

  // ============================================================================
  // Coding Plan International Updates
  // ============================================================================
  'New model configurations are available for {{region}}. Update now?':
    'Neue Modellkonfigurationen sind für {{region}} verfügbar. Jetzt aktualisieren?',
  '{{region}} configuration updated successfully. Model switched to "{{model}}".':
    '{{region}}-Konfiguration erfolgreich aktualisiert. Modell auf "{{model}}" umgeschaltet.',
  // ============================================================================
  // Context Usage Component
  // ============================================================================
  'Context Usage': 'Kontextnutzung',
  '% used': '% verwendet',
  '% context used': '% des Kontexts verwendet',
  'Clipboard text exceeds the {{limit}} MiB limit. Try pasting less text.':
    'Der Text in der Zwischenablage überschreitet das Limit von {{limit}} MiB. Versuchen Sie, weniger Text einzufügen.',
  'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.':
    'Bilder können nicht aus der Zwischenablage eingefügt werden, weil das native Zwischenablagemodul nicht geladen werden konnte. Installieren Sie Qwen Code neu oder verwenden Sie die Installation über npm.',
  'Clipboard image paste is unavailable: no supported clipboard tool was reached. On Linux, install `wl-clipboard` (Wayland) or `xclip` (X11), or set DISPLAY/WAYLAND_DISPLAY if running headless.':
    'Bilder können nicht aus der Zwischenablage eingefügt werden: Es wurde kein unterstütztes Zwischenablage-Tool erreicht. Installieren Sie unter Linux `wl-clipboard` (Wayland) oder `xclip` (X11) oder setzen Sie DISPLAY/WAYLAND_DISPLAY, wenn keine grafische Oberfläche läuft.',
  ' · {{marketplace}} (Tab to clear)':
    ' · {{marketplace}} (Tab zum Zurücksetzen)',
  '"{{name}}" {{state}}.': '"{{name}}" {{state}}.',
  '(Tab / ←→ to switch)': '(Tab / ←→ zum Wechseln)',
  '+ Add new marketplace': '+ Neuen Marketplace hinzufügen',
  '+ Install a new extension': '+ Neue Erweiterung installieren',
  Actions: 'Aktionen',
  'Add Marketplace': 'Marketplace hinzufügen',
  'Add a marketplace in the Sources tab to discover extensions.':
    'Fügen Sie im Tab „Quellen“ einen Marketplace hinzu, um Erweiterungen zu entdecken.',
  'Add new': 'Neu hinzufügen',
  'Add to Favorites': 'Zu Favoriten hinzufügen',
  'Added "{{name}}" to favorites.': '"{{name}}" zu Favoriten hinzugefügt.',
  'Added marketplace "{{name}}".': 'Marketplace "{{name}}" hinzugefügt.',
  'Adding...': 'Wird hinzugefügt...',
  'Back to extension list': 'Zurück zur Erweiterungsliste',
  'Browse extensions ({{count}})': 'Erweiterungen durchsuchen ({{count}})',
  'By: {{a}}': 'Von: {{a}}',
  'Change scope': 'Bereich ändern',
  'Change scope for "{{name}}":': 'Bereich für "{{name}}" ändern:',
  'Changing scope...': 'Bereich wird geändert...',
  'Uninstalling "{{name}}"...': '"{{name}}" wird deinstalliert...',
  'Update available for "{{name}}".': 'Update für "{{name}}" verfügbar.',
  '"{{name}}" is already up to date.': '"{{name}}" ist bereits aktuell.',
  'Checking "{{name}}" for updates...':
    '"{{name}}" wird auf Updates geprüft...',
  '"{{name}}" does not support update checks.':
    '"{{name}}" unterstützt keine Update-Prüfung.',
  '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).':
    '"{{name}}" kann nicht auf Updates geprüft werden (Plugins aus dem Claude-Marketplace werden durch Neuinstallation aktualisiert).',
  'Failed to check "{{name}}" for updates.':
    '"{{name}}" konnte nicht auf Updates geprüft werden.',
  'Claude plugin marketplace': 'Claude-Plugin-Marketplace',
  Commands: 'Befehle',
  'Components:': 'Komponenten:',
  'Could not load this marketplace.':
    'Dieser Marketplace konnte nicht geladen werden.',
  'Current: {{scope}}': 'Aktuell: {{scope}}',
  Disabled: 'Deaktiviert',
  Discover: 'Entdecken',
  'Disabling "{{name}}"...': '"{{name}}" wird deaktiviert...',
  'Disabling MCP "{{name}}"...': 'MCP "{{name}}" wird deaktiviert...',
  'Discover extensions': 'Erweiterungen entdecken',
  'Discovering extensions...': 'Erweiterungen werden gesucht...',
  'Enabling "{{name}}"...': '"{{name}}" wird aktiviert...',
  'Enabling MCP "{{name}}"...': 'MCP "{{name}}" wird aktiviert...',
  'Enter extension source:': 'Quelle der Erweiterung eingeben:',
  'Enter marketplace source (Claude format):':
    'Quelle des Marketplace eingeben (Claude-Format):',
  'Examples:': 'Beispiele:',
  'Extension details': 'Erweiterungsdetails',
  'Extension v{{version}}': 'Erweiterung v{{version}}',
  'Extensions are not available in this environment.':
    'Erweiterungen sind in dieser Umgebung nicht verfügbar.',
  'Failed to open {{url}}': '{{url}} konnte nicht geöffnet werden',
  Favorites: 'Favoriten',
  'Global (User Scope)': 'Global (Benutzerbereich)',
  'Install Extension': 'Erweiterung installieren',
  'Install for the current workspace (project scope)':
    'Für den aktuellen Arbeitsbereich installieren (Projektbereich)',
  'Install for you (user scope)':
    'Für das eigene Konto installieren (Benutzerbereich)',
  'Install {{count}} extension(s) to which scope?':
    'In welchem Bereich {{count}} Erweiterung(en) installieren?',
  Installed: 'Installiert',
  'Installed extension "{{name}}".': 'Erweiterung "{{name}}" installiert.',
  'Installed extensions ({{count}}):':
    'Installierte Erweiterungen ({{count}}):',
  'Installed {{count}} extension(s).': '{{count}} Erweiterung(en) installiert.',
  '{{name}}: installed, but the scope rollback failed — it may be disabled at all scopes; re-enable it from the Installed tab.':
    '{{name}}: installiert, aber das Zurücksetzen des Bereichs ist fehlgeschlagen. Die Erweiterung ist möglicherweise in allen Bereichen deaktiviert; aktivieren Sie sie im Tab „Installiert“ wieder.',
  'Could not change scope, and the rollback also failed — "{{name}}" may be disabled at all scopes. Re-enable it from the Installed tab. ({{error}})':
    'Der Bereich konnte nicht geändert werden und auch das Zurücksetzen ist fehlgeschlagen. "{{name}}" ist möglicherweise in allen Bereichen deaktiviert. Aktivieren Sie die Erweiterung im Tab „Installiert“ wieder. ({{error}})',
  'Installed {{ok}}, failed {{fail}}: {{detail}}':
    '{{ok}} installiert, {{fail}} fehlgeschlagen: {{detail}}',
  'Installing...': 'Wird installiert...',
  'Last updated: {{date}}': 'Zuletzt aktualisiert: {{date}}',
  MCP: 'MCP',
  'MCP "{{name}}" {{state}}.': 'MCP "{{name}}" {{state}}.',
  'MCP servers': 'MCP-Server',
  'Mark for Update': 'Zum Aktualisieren vormerken',
  Marketplaces: 'Marketplaces',
  'No extensions discovered.': 'Keine Erweiterungen gefunden.',
  'No extensions match your search.': 'Keine Erweiterungen passen zur Suche.',
  'No extensions or marketplaces added yet.':
    'Noch keine Erweiterungen oder Marketplaces hinzugefügt.',
  'No homepage available.': 'Keine Homepage verfügbar.',
  'No installable extensions selected.':
    'Keine installierbaren Erweiterungen ausgewählt.',
  'No plugins or MCP servers installed.':
    'Keine Plugins oder MCP-Server installiert.',
  None: 'Keine',
  'Note: Uninstall permanently removes this extension.':
    'Hinweis: Durch das Deinstallieren wird diese Erweiterung dauerhaft entfernt.',
  'Open homepage': 'Homepage öffnen',
  'Project (Workspace)': 'Projekt (Arbeitsbereich)',
  'Refreshed {{count}} extension(s).': '{{count}} Erweiterung(en) neu geladen.',
  'Remove from Favorites': 'Aus Favoriten entfernen',
  'Remove marketplace': 'Marketplace entfernen',
  'Remove marketplace "{{name}}"?': 'Marketplace "{{name}}" entfernen?',
  'Removed "{{name}}" from favorites.': '"{{name}}" aus Favoriten entfernt.',
  'Removed marketplace "{{name}}".': 'Marketplace "{{name}}" entfernt.',
  'Scope:': 'Bereich:',
  'Set "{{name}}" scope to {{scope}}.':
    'Bereich von "{{name}}" auf {{scope}} gesetzt.',
  Sources: 'Quellen',
  'Type to search · Space to toggle · Enter to view · Ctrl+R refresh · Esc to go back':
    'Tippen: suchen · Leertaste: umschalten · Enter: anzeigen · Ctrl+R: neu laden · Esc: zurück',
  Uninstall: 'Deinstallieren',
  'Uninstalled "{{name}}".': '"{{name}}" deinstalliert.',
  'Update Now': 'Jetzt aktualisieren',
  'Update marketplace': 'Marketplace aktualisieren',
  'Update marketplace (last updated {{date}})':
    'Marketplace aktualisieren (zuletzt aktualisiert: {{date}})',
  'Could not update marketplace "{{name}}".':
    'Marketplace "{{name}}" konnte nicht aktualisiert werden.',
  'Updated "{{name}}".': '"{{name}}" aktualisiert.',
  'Updated marketplace "{{name}}".': 'Marketplace "{{name}}" aktualisiert.',
  'Use the Discover tab to find and install plugins.':
    'Im Tab „Entdecken“ lassen sich Plugins finden und installieren.',
  'Version: {{v}}': 'Version: {{v}}',
  'Will install:': 'Wird installiert:',
  'Would open: {{url}}': 'Würde öffnen: {{url}}',
  'Y/Enter to confirm · N/Esc to cancel':
    'Y/Enter zum Bestätigen · N/Esc zum Abbrechen',
  'Press R to retry · Esc to go back':
    'R zum erneuten Versuchen · Esc zum Zurückgehen',
  'Enter to select · R refresh · Esc to go back':
    'Enter zum Auswählen · R zum Neuladen · Esc zum Zurückgehen',
  'from {{marketplace}}': 'aus {{marketplace}}',
  installed: 'installiert',
  '{{count}} Agents': '{{count}} Agenten',
  '{{count}} Workflows': '{{count}} Workflows',
  '{{count}} Commands': '{{count}} Befehle',
  '{{count}} MCP': '{{count}} MCP',
  '{{count}} Skills': '{{count}} Skills',
  '{{count}} available extensions': '{{count}} verfügbare Erweiterungen',
  '↑ more above': '↑ weitere oben',
  '↑↓ navigate · Enter open · d remove marketplace · Esc close':
    '↑↓ navigieren · Enter öffnen · d Marketplace entfernen · Esc schließen',
  '↑↓ navigate · Enter select · Esc close':
    '↑↓ navigieren · Enter auswählen · Esc schließen',
  '↑↓ navigate · Enter select · d remove marketplace · Esc close':
    '↑↓ navigieren · Enter auswählen · d Marketplace entfernen · Esc schließen',
  '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close':
    '↑↓ navigieren · Leertaste an/aus · f Favorit · Enter Details · Esc schließen',
  '↓ more below': '↓ weitere unten',
  '⚠ Make sure you trust an extension before installing, updating, or using it. We cannot verify what MCP servers, files, or other software an extension includes, or that it works as intended. See the extension homepage for more information.':
    '⚠ Installieren, aktualisieren und verwenden Sie nur Erweiterungen, denen Sie vertrauen. Wir können nicht prüfen, welche MCP-Server, Dateien oder andere Software eine Erweiterung enthält oder ob sie wie vorgesehen funktioniert. Weitere Informationen finden Sie auf der Homepage der Erweiterung.',
  'toolDisplayName.Exec': 'Ausführen',
  'toolDisplayName.Edit': 'Bearbeiten',
  'toolDisplayName.WriteFile': 'Datei schreiben',
  'toolDisplayName.ReadFile': 'Datei lesen',
  'toolDisplayName.ZoomImage': 'Bild vergrößern',
  'toolDisplayName.Grep': 'Grep',
  'toolDisplayName.Glob': 'Glob',
  'toolDisplayName.Shell': 'Befehl ausführen',
  'toolDisplayName.Shell Command': 'Shell-Befehl',
  'toolDisplayName.TodoList': 'Aufgabenliste',
  'toolDisplayName.Goal': 'Ziel',
  'toolDisplayName.UpdateGoal': 'Ziel aktualisieren',
  'toolDisplayName.ProposeGoal': 'Ziel vorschlagen',
  'toolDisplayName.SaveMemory': 'Erinnerung speichern',
  'toolDisplayName.ManageMemory': 'Speicher verwalten',
  'toolDisplayName.SearchMemory': 'Speicher durchsuchen',
  'toolDisplayName.Agent': 'Agent',
  'toolDisplayName.Advisor': 'Advisor',
  'toolDisplayName.Artifact': 'Artefakt',
  'toolDisplayName.RecordArtifact': 'Artefakt erfassen',
  'toolDisplayName.RecordSource': 'Quelle erfassen',
  'toolDisplayName.ReportFindings': 'Befunde melden',
  'toolDisplayName.DisplayImage': 'Bild anzeigen',
  'toolDisplayName.PruneToolResult': 'Tool-Ergebnis kürzen',
  'toolDisplayName.Skill': 'Skill',
  'toolDisplayName.EnterPlanMode': 'Plan-Modus starten',
  'toolDisplayName.ExitPlanMode': 'Plan-Modus beenden',
  'toolDisplayName.WebFetch': 'Webseite abrufen',
  'toolDisplayName.WebSearch': 'Websuche',
  'toolDisplayName.ListFiles': 'Dateien auflisten',
  'toolDisplayName.Lsp': 'LSP',
  'toolDisplayName.AskUserQuestion': 'Rückfrage stellen',
  'toolDisplayName.AskUserQuestionAsync': 'Rückfrage stellen (asynchron)',
  'toolDisplayName.WaitForUserInput': 'Auf Eingabe warten',
  'toolDisplayName.CronCreate': 'Geplante Aufgabe erstellen',
  'toolDisplayName.CronList': 'Geplante Aufgaben auflisten',
  'toolDisplayName.CronDelete': 'Geplante Aufgabe löschen',
  'toolDisplayName.AutofixPr': 'PR automatisch korrigieren',
  'toolDisplayName.LoopWakeup': 'Schleife fortsetzen',
  'toolDisplayName.CreateSubSession': 'Untersitzung erstellen',
  'toolDisplayName.ListSubSessions': 'Untersitzungen auflisten',
  'toolDisplayName.WaitSubSessions': 'Auf Untersitzungen warten',
  'toolDisplayName.ListAgents': 'Agenten auflisten',
  'toolDisplayName.GetContextRemaining': 'Verbleibenden Kontext abfragen',
  'toolDisplayName.TaskCreate': 'Aufgabe erstellen',
  'toolDisplayName.TaskUpdate': 'Aufgabe aktualisieren',
  'toolDisplayName.TaskList': 'Aufgaben auflisten',
  'toolDisplayName.TaskStop': 'Aufgabe stoppen',
  'toolDisplayName.TeamCreate': 'Team erstellen',
  'toolDisplayName.TeamDelete': 'Team löschen',
  'toolDisplayName.TeamPlanApproval': 'Teamplan genehmigen',
  'toolDisplayName.SendMessage': 'Nachricht senden',
  'toolDisplayName.RequestShutdown': 'Beenden anfordern',
  'toolDisplayName.StructuredOutput': 'Strukturierte Ausgabe',
  'toolDisplayName.Monitor': 'Monitor',
  'toolDisplayName.NotebookEdit': 'Notebook bearbeiten',
  'toolDisplayName.ToolSearch': 'Tools suchen',
  'toolDisplayName.ToolCall': 'Tool aufrufen',
  'toolDisplayName.EnterWorktree': 'Worktree öffnen',
  'toolDisplayName.ExitWorktree': 'Worktree verlassen',
  'toolDisplayName.Workflow': 'Workflow',
  'toolDisplayName.ReadMcpResource': 'MCP-Ressource lesen',
  'toolDisplayName.McpEvents': 'MCP-Ereignisse',
  'toolDisplayName.SubscribeMcpEvent': 'MCP-Ereignis abonnieren',
  'Context exceeds limit! Use /compress or /clear to reduce.':
    'Kontext überschreitet Limit! Verwenden Sie /compress oder /clear zum Reduzieren.',
  'No API response yet. Send a message to see actual usage.':
    'Noch keine API-Antwort. Senden Sie eine Nachricht, um die tatsächliche Nutzung anzuzeigen.',
  'Estimated usage, including the conversation':
    'Geschätzte Nutzung inkl. Unterhaltung',
  'No provider usage yet. These are local estimates, including the conversation.':
    'Noch keine Nutzungsdaten vom Anbieter. Dies sind lokale Schätzungen einschließlich der Unterhaltung.',
  'Estimated pre-conversation overhead':
    'Geschätzter Grundverbrauch vor der Unterhaltung',
  'Context window': 'Kontextfenster',
  tokens: 'Token',
  Used: 'Verwendet',
  Free: 'Frei',
  'Autocompact buffer': 'Komprimierungspuffer',
  'Usage by category': 'Verwendung nach Kategorie',
  'System prompt': 'System-Prompt',
  'Built-in tools': 'Integrierte Tools',
  'MCP tools': 'MCP-Tools',
  'Instruction files': 'Anweisungsdateien',
  'Auto memory': 'Auto-Speicher',
  'Memory files': 'Speicherdateien',
  Skills: 'Skills',
  Messages: 'Nachrichten',
  'Startup context': 'Startkontext',
  Unattributed: 'Nicht zugeordnet',
  'Cached prefix': 'Cache-Präfix',
  'Run /context detail for per-item breakdown.':
    'Führen Sie /context detail für eine Aufschlüsselung nach Elementen aus.',
  active: 'aktiv',
  'body loaded': 'Inhalt geladen',
  memory: 'Speicher',
  '{{region}} configuration updated successfully.':
    '{{region}}-Konfiguration erfolgreich aktualisiert.',
  'Authenticated successfully with {{region}}. API key and model configs saved to settings.json.':
    'Erfolgreich mit {{region}} authentifiziert. API Key und Modellkonfigurationen wurden in settings.json gespeichert.',
  'Tip: Use /model to switch between available Coding Plan models.':
    'Tipp: Verwenden Sie /model, um zwischen verfügbaren Coding Plan-Modellen zu wechseln.',
  'Type something...': 'Etwas eingeben...',
  Submit: 'Senden',
  'Submit answers': 'Antworten senden',
  Cancel: 'Abbrechen',
  'Your answers:': 'Ihre Antworten:',
  '(not answered)': '(nicht beantwortet)',
  '(Recommended)': '(Empfohlen)',
  'Ready to submit your answers?': 'Bereit, Ihre Antworten zu senden?',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select':
    '↑/↓: Navigieren | ←/→: Tabs wechseln | Enter: Auswählen',
  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navigieren | ←/→: Tabs wechseln | Leertaste: Umschalten | Enter: Bestätigen | Esc: Abbrechen',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel':
    '↑/↓: Navigieren | ←/→: Tabs wechseln | Enter: Auswählen | Esc: Abbrechen',
  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navigieren | Leertaste: Umschalten | Enter: Bestätigen | Esc: Abbrechen',
  '↑/↓: Navigate | Enter: Select | Esc: Cancel':
    '↑/↓: Navigieren | Enter: Auswählen | Esc: Abbrechen',
  'Authenticate using Qwen OAuth': 'Mit Qwen OAuth authentifizieren',
  'Authenticate using Alibaba Cloud Coding Plan':
    'Mit Alibaba Cloud Coding Plan authentifizieren',
  'Region for Coding Plan (china/global)':
    'Region für Coding Plan (china/global)',
  'API key for Coding Plan': 'API Key für Coding Plan',
  'Show current authentication status':
    'Aktuellen Authentifizierungsstatus anzeigen',
  'Authentication completed successfully.':
    'Authentifizierung erfolgreich abgeschlossen.',
  'Starting Qwen OAuth authentication...':
    'Qwen OAuth-Authentifizierung wird gestartet...',
  'Successfully authenticated with Qwen OAuth.':
    'Erfolgreich mit Qwen OAuth authentifiziert.',
  'Failed to authenticate with Qwen OAuth: {{error}}':
    'Authentifizierung mit Qwen OAuth fehlgeschlagen: {{error}}',
  'Processing Alibaba Cloud Coding Plan authentication...':
    'Alibaba Cloud Coding Plan-Authentifizierung wird verarbeitet...',
  'Successfully authenticated with Alibaba Cloud Coding Plan.':
    'Erfolgreich mit Alibaba Cloud Coding Plan authentifiziert.',
  'Failed to authenticate with Coding Plan: {{error}}':
    'Authentifizierung mit Coding Plan fehlgeschlagen: {{error}}',
  '阿里云百炼 (aliyun.com)': '阿里云百炼 (aliyun.com)',
  'Get or set any setting by dot-path key':
    'Beliebige Einstellung über ihren Schlüssel in Punktnotation lesen oder setzen',
  'Invalid boolean value: "{{value}}". Use "true" or "false".':
    'Ungültiger boolescher Wert: "{{value}}". Verwenden Sie "true" oder "false".',
  'Cannot toggle a number setting. Provide a value: key=<number>.':
    'Eine Zahleneinstellung kann nicht umgeschaltet werden. Geben Sie einen Wert an: key=<number>.',
  'Invalid number value: "{{value}}".': 'Ungültiger Zahlenwert: "{{value}}".',
  'Cannot toggle a string setting. Provide a value: key=<value>.':
    'Eine Texteinstellung kann nicht umgeschaltet werden. Geben Sie einen Wert an: key=<value>.',
  'Cannot toggle an enum setting. Provide one of: {{options}}.':
    'Eine Auswahleinstellung kann nicht umgeschaltet werden. Geben Sie einen dieser Werte an: {{options}}.',
  'Invalid enum value: "{{value}}". Valid values: {{options}}.':
    'Ungültiger Auswahlwert: "{{value}}". Gültige Werte: {{options}}.',
  'Setting "{{type}}" type cannot be set via /config. Edit settings.json directly.':
    'Einstellungen vom Typ "{{type}}" können nicht über /config gesetzt werden. Bearbeiten Sie settings.json direkt.',
  'Unsupported setting type: "{{type}}".':
    'Nicht unterstützter Einstellungstyp: "{{type}}".',
  'Available settings:': 'Verfügbare Einstellungen:',
  'Unknown setting key: "{{key}}". Did you mean "{{suggestion}}"?':
    'Unbekannter Einstellungsschlüssel: "{{key}}". Meinten Sie "{{suggestion}}"?',
  'Unknown setting key: "{{key}}".':
    'Unbekannter Einstellungsschlüssel: "{{key}}".',
  'Failed to set "{{key}}": {{error}}':
    '"{{key}}" konnte nicht gesetzt werden: {{error}}',
  'Set {{key}} = {{value}}': '{{key}} = {{value}} gesetzt',
  '(This setting requires a restart to take effect.)':
    '(Diese Einstellung wird erst nach einem Neustart wirksam.)',
  '(Security-sensitive setting — verify you are not exposing credentials.)':
    '(Sicherheitsrelevante Einstellung: Prüfen Sie, dass Sie keine Zugangsdaten offenlegen.)',
  'Setting tools.approvalMode to "yolo" is blocked via /config for security reasons. Edit settings.json directly if you understand the risks.':
    'Das Setzen von tools.approvalMode auf "yolo" ist über /config aus Sicherheitsgründen gesperrt. Bearbeiten Sie settings.json direkt, wenn Sie die Risiken verstehen.',
  '(empty)': '(leer)',
  Global: 'Global',
  'Alibaba Cloud (alibabacloud.com)': 'Alibaba Cloud (alibabacloud.com)',
  'Select region for Coding Plan:': 'Region für Coding Plan auswählen:',
  'Enter your Coding Plan API key: ':
    'Geben Sie Ihren Coding Plan API Key ein: ',
  'Select authentication method:': 'Authentifizierungsmethode auswählen:',
  '\n=== Authentication Status ===\n': '\n=== Authentifizierungsstatus ===\n',
  '⚠  No authentication method configured.\n':
    '⚠  Keine Authentifizierungsmethode konfiguriert.\n',
  'Run one of the following commands to get started:\n':
    'Führen Sie einen der folgenden Befehle aus, um zu beginnen:\n',
  '  qwen auth qwen-oauth     - Authenticate with Qwen OAuth (discontinued)':
    '  qwen auth qwen-oauth     - Mit Qwen OAuth authentifizieren (eingestellt)',
  'Or simply run:': 'Oder einfach ausführen:',
  '  qwen auth                - Interactive authentication setup\n':
    '  qwen auth                - Interaktive Authentifizierungseinrichtung\n',
  '✓ Authentication Method: Qwen OAuth':
    '✓ Authentifizierungsmethode: Qwen OAuth',
  '  Type: Free tier (discontinued 2026-04-15)':
    '  Typ: Kostenloses Kontingent (eingestellt 2026-04-15)',
  '  Limit: No longer available': '  Limit: Nicht mehr verfügbar',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.':
    'Das kostenlose Qwen OAuth-Kontingent wurde am 2026-04-15 eingestellt. Führen Sie /auth aus, um zu Coding Plan, OpenRouter, Fireworks AI oder einem anderen Anbieter zu wechseln.',
  '✓ Authentication Method: Alibaba Cloud Coding Plan':
    '✓ Authentifizierungsmethode: Alibaba Cloud Coding Plan',
  'Global - Alibaba Cloud': 'Global - Alibaba Cloud',
  '  Region: {{region}}': '  Region: {{region}}',
  '  Current Model: {{model}}': '  Aktuelles Modell: {{model}}',
  '  Config Version: {{version}}': '  Konfigurationsversion: {{version}}',
  '  Status: API key configured\n': '  Status: API Key konfiguriert\n',
  '⚠  Authentication Method: Alibaba Cloud Coding Plan (Incomplete)':
    '⚠  Authentifizierungsmethode: Alibaba Cloud Coding Plan (Unvollständig)',
  '  Issue: API key not found in environment or settings\n':
    '  Problem: API Key nicht in Umgebung oder Einstellungen gefunden\n',
  '  Run `qwen auth coding-plan` to re-configure.\n':
    '  Führen Sie `qwen auth coding-plan` aus, um neu zu konfigurieren.\n',
  '✓ Authentication Method: {{type}}': '✓ Authentifizierungsmethode: {{type}}',
  '  Status: Configured\n': '  Status: Konfiguriert\n',
  'Failed to check authentication status: {{error}}':
    'Authentifizierungsstatus konnte nicht überprüft werden: {{error}}',
  'Select an option:': 'Option auswählen:',
  'Raw mode not available. Please run in an interactive terminal.':
    'Raw-Modus nicht verfügbar. Bitte in einem interaktiven Terminal ausführen.',
  '(Use ↑ ↓ arrows to navigate, Enter to select, Ctrl+C to exit)\n':
    '(↑ ↓ Pfeiltasten zum Navigieren, Enter zum Auswählen, Ctrl+C zum Beenden)\n',
  'to expand details': 'zum Erweitern der Details',
  'Switch to plan mode or exit plan mode':
    'In den Plan-Modus wechseln oder den Plan-Modus verlassen',
  'Set the reasoning effort for the current model.':
    'Die Denkintensität des aktuellen Modells festlegen.',
  'The current model does not expose reasoning effort tiers.':
    'Beim aktuellen Modell lässt sich die Denkintensität nicht auswählen.',
  'Choose the output style that shapes how responses are written ({{styles}}, or a custom style name).':
    'Ausgabestil auswählen, der die Form der Antworten bestimmt ({{styles}} oder der Name eines eigenen Stils).',
  'It is saved but does not apply while this workspace is untrusted.':
    'Die Einstellung ist gespeichert, gilt aber nicht, solange dieser Arbeitsbereich nicht vertrauenswürdig ist.',
  'Set or control a session goal': 'Sitzungsziel festlegen oder steuern',
  'Exited plan mode. Previous approval mode restored.':
    'Plan-Modus verlassen. Vorheriger Genehmigungsmodus wiederhergestellt.',
  'Enabled plan mode. The agent will analyze and plan without executing tools.':
    'Plan-Modus aktiviert. Der Agent analysiert und plant, ohne Tools auszuführen.',
  'Already in plan mode. Use "/plan exit" to exit plan mode.':
    'Bereits im Plan-Modus. Verwenden Sie "/plan exit", um den Plan-Modus zu verlassen.',
  'Not in plan mode. Use "/plan" to enter plan mode first.':
    'Nicht im Plan-Modus. Verwenden Sie "/plan", um zuerst in den Plan-Modus zu gelangen.',
  "Set up Qwen Code's status line UI": 'Statuszeile von Qwen Code einrichten',

  // === Core: added from PR #3328 ===
  'Open the memory manager.': 'Den Speicher-Manager öffnen.',
  'Show current process memory diagnostics':
    'Speicherdiagnose des aktuellen Prozesses anzeigen',
  'Record a CPU profile for Chrome DevTools analysis':
    'CPU-Profil zur Analyse in den Chrome DevTools aufzeichnen',
  'Roll back a standalone update to the previous version':
    'Ein Standalone-Update auf die vorherige Version zurücksetzen',
  'Rollback is not available in ACP mode.':
    'Das Zurücksetzen ist im ACP-Modus nicht verfügbar.',
  'Rollback is only available for standalone installations.':
    'Das Zurücksetzen ist nur für Standalone-Installationen verfügbar.',
  'Rollback successful. Restart your terminal to use the previous version.':
    'Zurücksetzen erfolgreich. Starten Sie Ihr Terminal neu, um die vorherige Version zu verwenden.',
  'Rollback failed:': 'Zurücksetzen fehlgeschlagen:',
  'Rollback on Windows requires manual intervention. Rename qwen-code.old to qwen-code in your installation directory.':
    'Unter Windows muss das Zurücksetzen manuell erfolgen. Benennen Sie qwen-code.old in Ihrem Installationsverzeichnis in qwen-code um.',
  'Save a durable memory to the memory system.':
    'Eine dauerhafte Erinnerung im Speichersystem speichern.',
  'Open MCP management dialog': 'MCP-Verwaltungsdialog öffnen',
  'Manage extension settings': 'Erweiterungseinstellungen verwalten',
  prompts: 'Prompts',
  'Manage Extensions': 'Erweiterungen verwalten',
  'Extension Details': 'Erweiterungsdetails',
  'View Extension': 'Erweiterung anzeigen',
  'Update Extension': 'Erweiterung aktualisieren',
  'Disable Extension': 'Erweiterung deaktivieren',
  'Enable Extension': 'Erweiterung aktivieren',
  'Uninstall Extension': 'Erweiterung deinstallieren',
  'Select Scope': 'Bereich auswählen',
  'User Scope': 'Benutzerbereich',
  'Workspace Scope': 'Arbeitsbereich',
  'No extensions found.': 'Keine Erweiterungen gefunden.',
  'Toggle this help display': 'Diese Hilfe ein- oder ausblenden',
  'Toggle shell mode': 'Shell-Modus umschalten',
  'Open command menu': 'Befehlsmenü öffnen',
  'Add file context': 'Dateikontext hinzufügen',
  'Accept suggestion / Autocomplete':
    'Vorschlag akzeptieren / automatisch vervollständigen',
  'Reverse search history': 'Verlauf rückwärts durchsuchen',
  'Press ? again to close': 'Erneut ? drücken, um zu schließen',
  '? for shortcuts': '? für Tastenkürzel',
  'Pasting…': 'Wird eingefügt…',
  'Invalid approval mode "{{arg}}". Valid modes: {{modes}}':
    'Ungültiger Genehmigungsmodus "{{arg}}". Gültige Modi: {{modes}}',
  'Approval mode set to "{{mode}}"': 'Genehmigungsmodus auf "{{mode}}" gesetzt',
  'Are you sure you want to uninstall extension "{{name}}"?':
    'Sind Sie sicher, dass Sie die Erweiterung "{{name}}" deinstallieren möchten?',
  'This action cannot be undone.':
    'Diese Aktion kann nicht rückgängig gemacht werden.',
  'Extension "{{name}}" updated successfully.':
    'Erweiterung "{{name}}" erfolgreich aktualisiert.',
  'Name:': 'Name:',
  'MCP Servers:': 'MCP-Server:',
  'Settings:': 'Einstellungen:',
  'View Details': 'Details anzeigen',
  'Update failed:': 'Aktualisierung fehlgeschlagen:',
  'Updating {{name}}...': '{{name}} wird aktualisiert...',
  'Update complete!': 'Aktualisierung abgeschlossen!',
  'User (global)': 'Benutzer (global)',
  'Workspace (project-specific)': 'Arbeitsbereich (projektspezifisch)',
  'Disable "{{name}}" - Select Scope':
    '"{{name}}" deaktivieren - Bereich auswählen',
  'Enable "{{name}}" - Select Scope':
    '"{{name}}" aktivieren - Bereich auswählen',
  'No extension selected': 'Keine Erweiterung ausgewählt',
  '{{count}} extensions installed': '{{count}} Erweiterungen installiert',
  'up to date': 'aktuell',
  'update available': 'Update verfügbar',
  'checking...': 'wird geprüft...',
  'not updatable': 'nicht aktualisierbar',
  'Ask a quick side question without affecting the main conversation':
    'Eine kurze Nebenfrage stellen, ohne die Hauptunterhaltung zu beeinflussen',
  'Get a second opinion on the current conversation from a reviewer model':
    'Eine zweite Meinung zur aktuellen Unterhaltung von einem Prüfmodell einholen',
  'Configure the Advisor model': 'Advisor-Modell konfigurieren',
  'Disable Advisor': 'Advisor deaktivieren',
  'Select Advisor Model': 'Advisor-Modell auswählen',
  'Advisor disabled': 'Advisor deaktiviert',
  'Advisor set to {{model}}': 'Advisor auf {{model}} gesetzt',
  'Selected Advisor model is unavailable.':
    'Das ausgewählte Advisor-Modell ist nicht verfügbar.',
  'Advisor configuration is unavailable.':
    'Die Advisor-Konfiguration ist nicht verfügbar.',
  'Consulting advisor...': 'Advisor wird konsultiert...',
  'Advisor review failed: {{error}}':
    'Advisor-Prüfung fehlgeschlagen: {{error}}',
  'No conversation context available for /advisor':
    'Kein Gesprächskontext für /advisor verfügbar',
  'No conversation context available for /btw':
    'Kein Gesprächskontext für /btw verfügbar',
  'Focus too long (max {{max}} chars)': 'Fokus zu lang (max. {{max}} Zeichen)',
  'Another operation is in progress, wait for it to complete before running /advisor':
    'Ein anderer Vorgang läuft gerade. Warten Sie, bis er abgeschlossen ist, bevor Sie /advisor ausführen',
  'No response received.': 'Keine Antwort erhalten.',
  'No model configured.': 'Kein Modell konfiguriert.',
  'Manage Arena sessions': 'Arena-Sitzungen verwalten',
  'Start an Arena session with multiple models competing on the same task':
    'Eine Arena-Sitzung starten, in der mehrere Modelle dieselbe Aufgabe bearbeiten',
  'Stop the current Arena session': 'Die aktuelle Arena-Sitzung beenden',
  'Show the current Arena session status':
    'Den Status der aktuellen Arena-Sitzung anzeigen',
  'Select a model result and merge its diff into the current workspace':
    'Ein Modellergebnis auswählen und dessen Diff in den aktuellen Arbeitsbereich übernehmen',
  'No running Arena session found.': 'Keine laufende Arena-Sitzung gefunden.',
  'No Arena session found. Start one with /arena start.':
    'Keine Arena-Sitzung gefunden. Starten Sie eine mit /arena start.',
  'Arena session is still running. Wait for it to complete or use /arena stop first.':
    'Die Arena-Sitzung läuft noch. Warten Sie, bis sie abgeschlossen ist, oder verwenden Sie zuerst /arena stop.',
  'No successful agent results to select from. All agents failed or were cancelled.':
    'Keine erfolgreichen Agent-Ergebnisse zur Auswahl. Alle Agenten sind fehlgeschlagen oder wurden abgebrochen.',
  'Use /arena stop to end the session.':
    'Verwenden Sie /arena stop, um die Sitzung zu beenden.',
  'No idle agent found matching "{{name}}".':
    'Kein inaktiver Agent gefunden, der "{{name}}" entspricht.',
  'Failed to apply changes from {{label}}: {{error}}':
    'Anwenden der Änderungen von {{label}} fehlgeschlagen: {{error}}',
  'Applied changes from {{label}} to workspace. Arena session complete.':
    'Änderungen von {{label}} auf den Arbeitsbereich angewendet. Arena-Sitzung abgeschlossen.',
  'Discard all Arena results and clean up worktrees?':
    'Alle Arena-Ergebnisse verwerfen und Worktrees bereinigen?',
  'Arena results discarded. All worktrees cleaned up.':
    'Arena-Ergebnisse verworfen. Alle Worktrees wurden bereinigt.',
  'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.':
    'Arena wird im nicht-interaktiven Modus nicht unterstützt. Verwenden Sie den interaktiven Modus, um eine Arena-Sitzung zu starten.',
  'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.':
    'Arena wird im nicht-interaktiven Modus nicht unterstützt. Verwenden Sie den interaktiven Modus, um eine Arena-Sitzung zu beenden.',
  'Arena is not supported in non-interactive mode.':
    'Arena wird im nicht-interaktiven Modus nicht unterstützt.',
  'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.':
    'Es existiert bereits eine Arena-Sitzung. Verwenden Sie /arena stop oder /arena select, um sie zu beenden, bevor Sie eine neue starten.',
  'Usage: /arena start --models model1,model2 <task>':
    'Verwendung: /arena start --models model1,model2 <Aufgabe>',
  'Models to compete (required, at least 2)':
    'Wettbewerbsmodelle (erforderlich, mindestens 2)',
  'Format: authType:modelId or just modelId':
    'Format: authType:modelId oder nur modelId',
  'Arena requires at least 2 models. Use --models model1,model2 to specify.':
    'Arena benötigt mindestens 2 Modelle. Verwenden Sie --models model1,model2 zur Angabe.',
  'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}':
    'Arena mit {{count}} Agenten für Aufgabe "{{task}}" gestartet\nModelle:\n{{modelList}}',
  'Arena panes are running in tmux. Attach with: `{{command}}`':
    'Arena-Panels laufen in tmux. Verbinden mit: `{{command}}`',
  '[{{label}}] failed: {{error}}': '[{{label}}] fehlgeschlagen: {{error}}',
  'Loading suggestions...': 'Vorschläge werden geladen...',
  'Show context window usage breakdown. Use "/context detail" for per-item breakdown.':
    'Die Aufschlüsselung der Nutzung des Kontextfensters anzeigen. Für Details pro Element "/context detail" verwenden.',
  'Save the context window for the current model.':
    'Kontextfenster für das aktuelle Modell speichern.',
  'Show per-item context usage breakdown.':
    'Die Aufschlüsselung der Kontextnutzung pro Element anzeigen.',
  'No compression needed.': 'Keine Komprimierung erforderlich.',
  'Context tokens (prompt / auto / hard): {{prompt}} / {{auto}} / {{hard}}':
    'Kontext-Token (Prompt / Auto / Hart): {{prompt}} / {{auto}} / {{hard}}',
  'Session duration: {{duration}}': 'Sitzungsdauer: {{duration}}',
  'Prompts: {{count}}': 'Prompts: {{count}}',
  'API requests: {{count}}': 'API-Anfragen: {{count}}',
  'Tokens — prompt: {{prompt}}, output: {{output}}':
    'Token – Prompt: {{prompt}}, Ausgabe: {{output}}',
  'Tool calls: {{total}} ({{success}} ok, {{fail}} fail)':
    'Tool-Aufrufe: {{total}} ({{success}} erfolgreich, {{fail}} fehlgeschlagen)',
  'Files: +{{added}} / -{{removed}} lines':
    'Dateien: +{{added}} / -{{removed}} Zeilen',
  prompt: 'Prompt',
  output: 'Ausgabe',
  cached: 'Cache',
  'Estimated cost: ${{cost}}': 'Geschätzte Kosten: ${{cost}}',
  'No model usage data yet.': 'Noch keine Daten zur Modellnutzung.',
  'No tool usage data yet.': 'Noch keine Daten zur Tool-Nutzung.',

  // === Missing key backfill ===
  'for shell mode': 'für Shell-Modus',
  'for commands': 'für Befehle',
  'for file paths': 'für Dateipfade',
  'to clear input': 'zum Leeren der Eingabe',
  'to cycle approvals': 'zum Wechseln der Genehmigungsmodi',
  'to quit': 'zum Beenden',
  'for newline': 'für Zeilenumbruch',
  'to clear screen': 'zum Leeren des Bildschirms',
  'to search history': 'zum Durchsuchen des Verlaufs',
  'to paste images': 'zum Einfügen von Bildern',
  'for external editor': 'für externen Editor',
  'Updating...': 'Wird aktualisiert...',
  Unknown: 'Unbekannt',
  Error: 'Fehler',
  'Version:': 'Version:',
  "Use '/extensions install' to install your first extension.":
    "Verwenden Sie '/extensions install', um Ihre erste Erweiterung zu installieren.",
  'Value:': 'Wert:',
  'Press c to copy the authorization URL to your clipboard.':
    'Drücken Sie c, um die Autorisierungs-URL in die Zwischenablage zu kopieren.',
  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.':
    'Kopieranfrage an Ihr Terminal gesendet. Wenn das Einfügen leer ist, kopieren Sie die URL oben manuell.',
  'Cannot write to terminal — copy the URL above manually.':
    'Schreiben ins Terminal nicht möglich — kopieren Sie die URL oben manuell.',
  'Tips:': 'Tipps:',
  'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})':
    'Erneuter Versuch in {{seconds}} Sekunden… (Versuch {{attempt}}/{{maxRetries}})',
  'Press Ctrl+Y to retry': 'Drücken Sie Ctrl+Y, um es erneut zu versuchen',
  'No failed request to retry.':
    'Keine fehlgeschlagene Anfrage zum Wiederholen.',
  'to retry last request': 'um die letzte Anfrage erneut zu versuchen',
  'to queue for the next turn': 'zum Einreihen für die nächste Runde',
  'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.':
    'Ungültiger API Key. Coding Plan API Keys beginnen mit "sk-sp-". Bitte prüfen.',
  'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.':
    'Ungültiger API Key. Pay-as-you-go-Keys beginnen mit "sk-" oder "sk-ws-". Token Plan Keys ("sk-sp-") benötigen den Token Plan Eintrag.',
  'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.':
    'Ungültiger API Key. Token Plan API Keys beginnen mit "sk-sp-". Erstellen Sie einen in der Token Plan Konsole oder verwenden Sie den Standard API Key Eintrag für einen Pay-as-you-go-Key.',
  'Lock release warning': 'Warnung zur Sperrfreigabe',
  'Metadata write warning': 'Warnung beim Schreiben der Metadaten',
  "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.":
    'Weitere Dream-Läufe können als gesperrt übersprungen werden, bis die nächste Sitzung die veraltete Sperrdatei bereinigt.',
  "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.":
    'Der Scheduler hat den Zeitstempel dieses Dream-Laufs nicht erkannt; der nächste Dream-Zyklus kann früher als üblich starten.',
  // === History collapse/expand commands ===
  'Set history to collapse by default when resuming a session':
    'Verlauf beim Fortsetzen einer Sitzung standardmäßig einklappen',
  'Set history to expand by default when resuming a session':
    'Verlauf beim Fortsetzen einer Sitzung standardmäßig ausklappen',
  'Expand the currently collapsed history transcript':
    'Den aktuell eingeklappten Verlauf ausklappen',
  'Control history display preferences and visibility':
    'Anzeige und Sichtbarkeit des Verlaufs steuern',
  'History will be collapsed by default for future resumed sessions.':
    'Der Verlauf wird bei künftig fortgesetzten Sitzungen standardmäßig eingeklappt.',
  'History will be expanded by default for future resumed sessions.':
    'Der Verlauf wird bei künftig fortgesetzten Sitzungen standardmäßig ausgeklappt.',
  'History is already expanded in this session.':
    'Der Verlauf ist in dieser Sitzung bereits ausgeklappt.',
  'Usage: /history collapse-on-resume|expand-on-resume|expand-now':
    'Verwendung: /history collapse-on-resume|expand-on-resume|expand-now',
  'History collapsed: {{n}} messages hidden. Use /history expand-now to show.':
    'Verlauf eingeklappt: {{n}} Nachrichten ausgeblendet. Mit /history expand-now anzeigen.',

  // === Same-as-English optimization ===
  'Agents:': 'Agenten:',
  'Workflows:': 'Workflows:',
  Prompt: 'Prompt',
  'Prompts:': 'Prompts:',
  'Resources:': 'Ressourcen:',
  'Ref:': 'Referenz:',
  'Skills:': 'Skills:',
  remote: 'remote',
  '中国 (China)': 'China',
  '中国 (China) - 阿里云百炼': 'China - 阿里云百炼',

  // Stats Dashboard — Category 2
  'Activity Heatmap': 'Aktivitäts-Heatmap',
  Less: 'Weniger',
  More: 'Mehr',
  Sessions: 'Sitzungen',
  days: 'Tage',
  Duration: 'Dauer',
  Projects: 'Projekte',
  Name: 'Name',
  'Loading stats...': 'Statistiken werden geladen...',
  '↑ tabs · r to cycle dates · esc to close':
    '↑ Tabs · r zum Wechseln des Zeitraums · Esc zum Schließen',
  Cost: 'Kosten',
  '(no data)': '(keine Daten)',
  d: 'd',
  h: 'h',
  m: 'm',
  Input: 'Eingabe',
  'Tool calls': 'Tool-Aufrufe',
  'Code changes': 'Codeänderungen',
  Models: 'Modelle',
  'All time': 'Gesamtzeitraum',
  'Last 7 days': 'Letzte 7 Tage',
  'Last 30 days': 'Letzte 30 Tage',
  'N/A': 'k. A.',
  'Show usage statistics dashboard.': 'Nutzungsstatistik-Dashboard anzeigen.',

  // Stats Dashboard — keyboard hints (not translated)
  'tab \xB7 esc': 'Tab · Esc',
  'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc':
    'Tab · r Zeitraum · ←→ Monat · Esc',
  'tab \xB7 r dates \xB7 esc': 'Tab · r Zeitraum · Esc',
  Session: 'Sitzung',

  // Stats Dashboard — missing labels
  'API Requests': 'API-Anfragen',
  'Tool Calls': 'Tool-Aufrufe',
  'Success rate': 'Erfolgsrate',
  'Code Changes': 'Code-Änderungen',
  Tool: 'Tool',
  reqs: 'Anfr.',
  in: 'Eingabe',
  out: 'Ausgabe',
  'In/Out': 'Ein-/Ausgabe',
  // Update command
  'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.':
    'Updates auf eine bestimmte Version erfordern eine Standalone-Installation. Installieren Sie Version {{version}} manuell mit Ihrer Installationsmethode.',
  'Check for Qwen Code updates and install if available':
    'Auf Updates für Qwen Code prüfen und installieren, falls verfügbar',
  'Qwen Code update available! {{current}} → {{latest}}':
    'Update für Qwen Code verfügbar! {{current}} → {{latest}}',
  'A new version of Qwen Code is available! {{current}} → {{latest}}':
    'Eine neue Version von Qwen Code ist verfügbar! {{current}} → {{latest}}',
  'Qwen Code {{version}} is up to date!': 'Qwen Code {{version}} ist aktuell!',
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.':
    'Suche nach Updates fehlgeschlagen ({{reason}}). Bitte Netzwerk- oder Registry-Konfiguration prüfen.',
  'Update check skipped ({{reason}}) — run /update to retry.':
    'Update-Prüfung übersprungen ({{reason}}) — mit /update erneut versuchen.',
  'registry did not respond within {{seconds}}s':
    'Registry hat nicht innerhalb von {{seconds}} s geantwortet',
  'registry unreachable': 'Registry nicht erreichbar',
  'registry error': 'Registry-Fehler',
  'Unable to check for updates: {{reason}}':
    'Updates können nicht geprüft werden: {{reason}}',
  'Update successful! The new version will be used on your next run.':
    'Update erfolgreich! Die neue Version wird beim nächsten Start verwendet.',
  'An update is already in progress. Restart Qwen Code when it finishes.':
    'Ein Update läuft bereits. Starten Sie Qwen Code nach Abschluss des Updates neu.',
  'Update downloaded. It will be applied after you exit this session.':
    'Update heruntergeladen. Es wird nach dem Beenden dieser Sitzung angewendet.',
  'Update failed: {{error}}': 'Update fehlgeschlagen: {{error}}',
  'Downloading update...': 'Update wird heruntergeladen...',
  'Update successful! Please restart Qwen Code to use the new version. Switching model providers before restarting may not work correctly.':
    'Update erfolgreich! Bitte starten Sie Qwen Code neu, um die neue Version zu verwenden. Das Wechseln von Modellanbietern vor dem Neustart funktioniert möglicherweise nicht korrekt.',
  'Automatic update failed. Please try updating manually.':
    'Automatisches Update fehlgeschlagen. Bitte versuchen Sie, manuell zu aktualisieren.',
  'Automatic update failed: {{error}}. Re-run the installer to update manually.':
    'Automatisches Update fehlgeschlagen: {{error}}. Führen Sie das Installationsprogramm erneut aus, um manuell zu aktualisieren.',
  'Running from a local git clone. Please update with "git pull".':
    'Wird aus einem lokalen Git-Klon ausgeführt. Bitte mit "git pull" aktualisieren.',
  'Running via npx, update not applicable.':
    'Wird über npx ausgeführt, Update nicht anwendbar.',
  'Running via pnpx, update not applicable.':
    'Wird über pnpx ausgeführt, Update nicht anwendbar.',
  'Running via bunx, update not applicable.':
    'Wird über bunx ausgeführt, Update nicht anwendbar.',
  'Installed via Homebrew. Please update with "brew upgrade".':
    'Über Homebrew installiert. Bitte mit "brew upgrade" aktualisieren.',
  "Locally installed. Please update via your project's package.json.":
    'Lokal installiert. Bitte über die package.json Ihres Projekts aktualisieren.',
  'Update requires sudo. Please run:':
    'Das Update erfordert sudo. Bitte ausführen:',
  'Standalone install detected. Attempting to automatically update now...':
    'Standalone-Installation erkannt. Automatisches Update wird jetzt versucht...',
  'Standalone install detected. Please rerun the standalone installer to update:':
    'Standalone-Installation erkannt. Bitte führen Sie den Standalone-Installer zum Aktualisieren erneut aus:',
  'Run the following to update:': 'Führen Sie Folgendes zum Aktualisieren aus:',
  'Unable to auto-update this standalone installation. Please reinstall from:':
    'Diese Standalone-Installation kann nicht automatisch aktualisiert werden. Bitte neu installieren von:',
  'Manual update required. Please reinstall Qwen Code.':
    'Manuelles Update erforderlich. Bitte installieren Sie Qwen Code neu.',
  'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.':
    'Diese Sitzung verwendet das benutzerdefinierte Sandbox-Image {{image}}. Aktualisieren Sie das Image und starten Sie Qwen Code neu.',
  'Update Qwen Code on the host, then restart the sandbox.':
    'Aktualisieren Sie Qwen Code auf dem Host und starten Sie anschließend die Sandbox neu.',
  'The update will be installed after you exit this session.':
    'Das Update wird nach dem Beenden dieser Sitzung installiert.',
  'Run /update to install the update on the host.':
    'Führen Sie /update aus, um das Update auf dem Host zu installieren.',
  'Run /update to install the update.':
    'Führen Sie /update aus, um das Update zu installieren.',
  '⚠️ History gap: earlier conversation was lost before this point (storage interruption) and could not be recovered.':
    '⚠️ Lücke im Verlauf: Die frühere Unterhaltung vor diesem Punkt ging verloren (Speicherunterbrechung) und konnte nicht wiederhergestellt werden.',

  // ============================================================================
  // reload-plugins command
  // ============================================================================
  '{{count}} extension': '{{count}} Erweiterung',
  '{{count}} extensions': '{{count}} Erweiterungen',
  '{{count}} command': '{{count}} Befehl',
  '{{count}} commands': '{{count}} Befehle',
  '{{count}} skill': '{{count}} Skill',
  '{{count}} skills': '{{count}} Skills',
  '{{count}} agent': '{{count}} Agent',
  '{{count}} agents': '{{count}} Agenten',
  '{{count}} workflow': '{{count}} Workflow',
  '{{count}} workflows': '{{count}} Workflows',
  '{{count}} hook': '{{count}} Hook',
  '{{count}} hooks': '{{count}} Hooks',
  '{{count}} extension MCP server': '{{count}} MCP-Server aus Erweiterungen',
  '{{count}} extension MCP servers': '{{count}} MCP-Server aus Erweiterungen',
  '{{count}} extension LSP server': '{{count}} LSP-Server aus Erweiterungen',
  '{{count}} extension LSP servers': '{{count}} LSP-Server aus Erweiterungen',
  'Reload extension changes from disk': 'Änderungen an Erweiterungen neu laden',
  'Reloaded extensions: {{summary}}': 'Erweiterungen neu geladen: {{summary}}',
  'Reload failed: {{message}}': 'Neuladen fehlgeschlagen: {{message}}',
  'Reload failed.': 'Neuladen fehlgeschlagen.',
  'Extensions changed on disk. Run /reload-plugins to apply updates.':
    'Erweiterungen wurden auf dem Datenträger geändert. Führen Sie /reload-plugins aus, um die Änderungen anzuwenden.',
  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.':
    'Inhalte der Erweiterungen konnten nicht aktualisiert werden: {{message}}. Führen Sie /reload-plugins aus, um die Änderungen anzuwenden.',
  'Failed to refresh extension content. Run /reload-plugins to apply updates.':
    'Inhalte der Erweiterungen konnten nicht aktualisiert werden. Führen Sie /reload-plugins aus, um die Änderungen anzuwenden.',
  'Extension reload did not complete. Run /reload-plugins to try again.':
    'Das Neuladen der Erweiterungen wurde nicht abgeschlossen. Führen Sie /reload-plugins aus, um es erneut zu versuchen.',
  'Precondition check': 'Vorbedingung prüfen',
  'Precondition not met — this scheduled run was skipped.':
    'Vorbedingung nicht erfüllt. Diese geplante Ausführung wurde übersprungen.',
  'The precondition check was cancelled — this scheduled run was skipped.':
    'Die Prüfung der Vorbedingung wurde abgebrochen. Diese geplante Ausführung wurde übersprungen.',
  'The precondition check was interrupted — this scheduled run was skipped.':
    'Die Prüfung der Vorbedingung wurde unterbrochen. Diese geplante Ausführung wurde übersprungen.',
  'The precondition check failed — this scheduled run was skipped.':
    'Die Prüfung der Vorbedingung ist fehlgeschlagen. Diese geplante Ausführung wurde übersprungen.',
  'Running this scheduled task in a new session: {{link}}':
    'Diese geplante Aufgabe wird in einer neuen Sitzung ausgeführt: {{link}}',
  'This scheduled run could not be started: {{error}}':
    'Diese geplante Ausführung konnte nicht gestartet werden: {{error}}',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording. See the debug log for details.':
    'Die Sitzungsaufzeichnung wurde nach einem Schreibfehler beendet. Neue Nachrichten der betroffenen Sitzung werden nicht gespeichert. Prüfen Sie Speicherplatz und Berechtigungen und starten Sie anschließend eine neue Sitzung, um die Aufzeichnung fortzusetzen. Weitere Details finden Sie im Debug-Protokoll.',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.':
    'Die Sitzungsaufzeichnung wurde nach einem Schreibfehler beendet. Neue Nachrichten der betroffenen Sitzung werden nicht gespeichert. Prüfen Sie Speicherplatz und Berechtigungen und führen Sie anschließend `/clear` aus, um eine neue aufgezeichnete Sitzung zu starten. Weitere Details finden Sie im Debug-Protokoll.',

  // ==========================================================================
  // Auto-skill curator (/curator command)
  // ==========================================================================
  'Maintain project auto-skills based on recent use.':
    'Projekt-Auto-Skills anhand der letzten Nutzung verwalten.',
  'Show project auto-skill lifecycle status.':
    'Lebenszyklusstatus der Projekt-Auto-Skills anzeigen.',
  'Run project auto-skill lifecycle maintenance.':
    'Lebenszykluswartung der Projekt-Auto-Skills ausführen.',
  'Restore an archived project auto-skill.':
    'Einen archivierten Projekt-Auto-Skill wiederherstellen.',
  'Auto-skill curator': 'Auto-Skill-Kurator',
  'Last run: {{time}}': 'Letzter Durchlauf: {{time}}',
  'Active: {{count}}': 'Aktiv: {{count}}',
  'Stale: {{count}}': 'Veraltet: {{count}}',
  'Archived: {{count}}': 'Archiviert: {{count}}',
  'Stale skills:': 'Veraltete Skills:',
  'Pinned skills:': 'Fixierte Skills:',
  'Archived skills:': 'Archivierte Skills:',
  'Dry run complete.': 'Testlauf abgeschlossen.',
  'Curator run complete.': 'Kurator-Durchlauf abgeschlossen.',
  'Checked: {{count}}': 'Geprüft: {{count}}',
  'First observed: {{count}}': 'Erstmals erfasst: {{count}}',
  'Marked stale: {{count}}': 'Als veraltet markiert: {{count}}',
  'Reactivated: {{count}}': 'Reaktiviert: {{count}}',
  'Skipped archive collisions: {{count}}':
    'Übersprungene Archivierungskonflikte: {{count}}',
  'Archive candidates:': 'Archivierungskandidaten:',
  'Skipped archive collisions:': 'Übersprungene Archivierungskonflikte:',
  'Skipped rename errors: {{count}}':
    'Übersprungene Umbenennungsfehler: {{count}}',
  'Skipped rename errors:': 'Übersprungene Umbenennungsfehler:',
  '{{verb}}: {{count}}': '{{verb}}: {{count}}',
  'Would archive': 'Würde archivieren',
  Archived: 'Archiviert',
  'Failed to read auto-skill curator status: {{message}}':
    'Status des Auto-Skill-Kurators konnte nicht gelesen werden: {{message}}',
  'Usage: /curator run [--dry-run]': 'Verwendung: /curator run [--dry-run]',
  'Failed to run auto-skill curator: {{message}}':
    'Auto-Skill-Kurator konnte nicht ausgeführt werden: {{message}}',
  'Usage: /curator restore <directory>':
    'Verwendung: /curator restore <Verzeichnis>',
  'Restored auto-skill: {{name}}': 'Auto-Skill wiederhergestellt: {{name}}',
  'Failed to restore auto-skill: {{message}}':
    'Auto-Skill konnte nicht wiederhergestellt werden: {{message}}',
  'Exclude an auto-skill from automatic maintenance.':
    'Einen Auto-Skill von der automatischen Wartung ausschließen.',
  'Return a pinned auto-skill to automatic maintenance.':
    'Einen fixierten Auto-Skill wieder automatisch warten.',
  'Usage: /curator pin <directory>': 'Verwendung: /curator pin <Verzeichnis>',
  'Usage: /curator unpin <directory>':
    'Verwendung: /curator unpin <Verzeichnis>',
  'Pinned auto-skill: {{name}}': 'Auto-Skill fixiert: {{name}}',
  'Unpinned auto-skill: {{name}}': 'Fixierung aufgehoben: {{name}}',
  'Failed to update auto-skill pin: {{message}}':
    'Fixierung des Auto-Skills konnte nicht aktualisiert werden: {{message}}',
  'Auto-skill curator changes are disabled in safe mode.':
    'Änderungen durch den Auto-Skill-Kurator sind im Sicherheitsmodus deaktiviert.',
  'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.':
    'Änderungen durch den Auto-Skill-Kurator sind nur in vertrauenswürdigen Arbeitsbereichen verfügbar. Stufen Sie diesen Ordner mit `/trust` als vertrauenswürdig ein und versuchen Sie es erneut.',
  'Kept model as {{model}}': 'Modell {{model}} beibehalten',
  'Review messages held from other Qwen Code sessions (accept | deny), and manage trusted controllers (controllers | revoke)':
    'Zurückgehaltene Nachrichten aus anderen Qwen Code Sitzungen prüfen (accept | deny) und vertrauenswürdige Controller verwalten (controllers | revoke)',
  'Create a git commit with an AI-drafted message':
    'Git-Commit mit einer von KI entworfenen Nachricht erstellen',
  'Could not request an authorization link. Please try signing in again.':
    'Es konnte kein Autorisierungslink angefordert werden. Bitte erneut anmelden.',
  'Could not complete authorization. Please try signing in again.':
    'Die Autorisierung konnte nicht abgeschlossen werden. Bitte erneut anmelden.',
  'Could not read or save Qwen credentials. Check local file permissions and disk space.':
    'Die Qwen-Zugangsdaten konnten nicht gelesen oder gespeichert werden. Prüfen Sie die lokalen Dateiberechtigungen und den Speicherplatz.',
  'Could not refresh your Qwen session. Please try again.':
    'Ihre Qwen-Sitzung konnte nicht erneuert werden. Bitte erneut versuchen.',
  'You are signed out locally, but the remote session could not be revoked.':
    'Sie sind lokal abgemeldet, aber die Remote-Sitzung konnte nicht widerrufen werden.',
  'Could not remove local Qwen credentials. Check local file permissions.':
    'Die lokalen Qwen-Zugangsdaten konnten nicht entfernt werden. Prüfen Sie die lokalen Dateiberechtigungen.',
  'Authorization or access was denied.':
    'Autorisierung oder Zugriff wurde verweigert.',
  'Too many requests. Please try again later.':
    'Zu viele Anfragen. Bitte später erneut versuchen.',
  'The network request failed or timed out.':
    'Die Netzwerkanfrage ist fehlgeschlagen oder hat das Zeitlimit überschritten.',
  'The service returned an invalid response.':
    'Der Dienst hat eine ungültige Antwort zurückgegeben.',
  'Model: {{model}} · Run /usage to see your plan usage':
    'Modell: {{model}} · Mit /usage den Verbrauch im Plan anzeigen',
  'Type your request, or /usage': 'Anfrage eingeben oder /usage',
  'Try:': 'Beispiele:',
  'Open Qwen subscription plans': 'Qwen-Abonnements öffnen',
  'Could not open your browser. Visit {{url}}':
    'Der Browser konnte nicht geöffnet werden. Besuchen Sie {{url}}',
  'Qwen subscription plans: {{url}}': 'Qwen-Abonnements: {{url}}',
  'Sign out of your Qwen account': 'Vom Qwen-Konto abmelden',
  'This connection does not require /logout. Use /auth to switch model providers.':
    'Für diese Verbindung ist /logout nicht erforderlich. Mit /auth den Modellanbieter wechseln.',
  'This command is only available with Qwen Subscription login. Use /auth to sign in to Qwen Subscription.':
    'Dieser Befehl ist nur bei Anmeldung mit Qwen-Abonnement verfügbar. Mit /auth beim Qwen-Abonnement anmelden.',
  'Wait for the current response to finish before signing out.':
    'Warten Sie mit dem Abmelden, bis die aktuelle Antwort abgeschlossen ist.',
  'You are signed out, but the saved authentication selection could not be cleared.':
    'Sie sind abgemeldet, aber die gespeicherte Authentifizierungsauswahl konnte nicht gelöscht werden.',
  'Signed out of Qwen. Use /auth to sign in with another account.':
    'Von Qwen abgemeldet. Mit /auth bei einem anderen Konto anmelden.',
  'Tip: Run /usage to see your plan usage.':
    'Tipp: Mit /usage den Verbrauch im Plan anzeigen.',
  'Copied to clipboard': 'In die Zwischenablage kopiert',
  'Copy failed': 'Kopieren fehlgeschlagen',
  '(API error: {{error}})': '(API-Fehler: {{error}})',
  'API error': 'API-Fehler',
  '{{reason}} · retrying in {{seconds}}s · attempt {{attempt}}/{{max}}':
    '{{reason}} · neuer Versuch in {{seconds}} s · Versuch {{attempt}}/{{max}}',
  '←/→ browse earlier answers': '←/→ frühere Antworten durchblättern',
  'c copy': 'c kopieren',
  'x clear history': 'x Verlauf löschen',
  'Tip: Use /btw to ask a quick side question without interrupting the current work':
    'Tipp: Mit /btw eine kurze Nebenfrage stellen, ohne die laufende Arbeit zu unterbrechen',
  '(The model tried to call {{tool}} instead of answering directly. Try rephrasing or ask in the main conversation.)':
    '(Das Modell hat versucht, {{tool}} aufzurufen, statt direkt zu antworten. Formulieren Sie die Frage um oder stellen Sie sie in der Hauptunterhaltung.)',
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]':
    'Verwendung: /hooks [list | doctor | disable <Ziel|--broken|--all> | enable <Ziel|--all> | remove <Ziel> [--scope <Bereich>]]',
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.':
    'Es ist kein aktives Hook-System zum Neuladen vorhanden. Änderungen an den Hook-Einstellungen werden nach einem Neustart dieser Sitzung wirksam.',
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.':
    'Der Schalter für alle Hooks wurde gespeichert, aber sein Wert wird beim Initialisieren einer Sitzung gelesen; starten Sie diese Sitzung neu, um ihn anzuwenden.',
  'Settings could not be read; the previous hooks are still active.':
    'Die Einstellungen konnten nicht gelesen werden; die vorherigen Hooks sind weiterhin aktiv.',
  'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.':
    'Die Systemeinstellungen konnten nicht gelesen werden ({{paths}}); ihre Hooks bleiben unverändert und die übrigen Hook-Änderungen wurden angewendet.',
  'Settings written to {{scope}} could not be reloaded.':
    'Die in {{scope}} geschriebenen Einstellungen konnten nicht neu geladen werden.',
  'Workspace settings are not active here; use --scope user.':
    'Arbeitsbereichseinstellungen sind hier nicht aktiv; verwenden Sie --scope user.',
  'No {{event}} hooks are configured in {{scope}} settings.':
    'In den {{scope}}-Einstellungen sind keine {{event}}-Hooks konfiguriert.',
  'The {{event}} definition no longer exists.':
    'Die {{event}}-Definition existiert nicht mehr.',
  'Already disabled in user settings: {{key}}.':
    'Bereits in den Benutzereinstellungen deaktiviert: {{key}}.',
  'All {{count}} broken hook(s) are already disabled in user settings.':
    'Alle {{count}} defekten Hooks sind in den Benutzereinstellungen bereits deaktiviert.',
  'No matching entry for {{key}} was found in hooks.disabled.':
    'Kein passender Eintrag für {{key}} in hooks.disabled gefunden.',
  'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.':
    'Der Namenseintrag {{name}} in hooks.disabled wurde beibehalten: ein anderer Hook verwendet ihn noch.',
  'The same hook is still defined in system settings and keeps running; that file is administrator-owned.':
    'Derselbe Hook ist weiterhin in den Systemeinstellungen definiert und läuft; diese Datei wird administrativ verwaltet.',
  'Remove: /hooks remove {{target}}': 'Entfernen: /hooks remove {{target}}',
  'Per-hook switches persist settings; they do not guarantee an immediate live-session change.':
    'Schalter für einzelne Hooks speichern Einstellungen; sie garantieren keine sofortige Änderung in der laufenden Sitzung.',
  'A target is required.': 'Ein Ziel ist erforderlich.',
  'System hooks live in an administrator-owned settings file and cannot be removed here.':
    'System-Hooks liegen in einer administrativ verwalteten Einstellungsdatei und können hier nicht entfernt werden.',
  'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.':
    'Der vollständige Schlüssel passt zu mehreren Hook-Definitionen in diesem Bereich. Entfernen Sie den Hook über einen eindeutigen Hook-Namen oder bearbeiten Sie settings.json.',
  'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.':
    'Der vollständige Schlüssel passt zu unterschiedlichen Hook-Definitionen in mehreren Bereichen. Geben Sie --scope user oder --scope workspace an oder entfernen Sie den Hook über einen eindeutigen Hook-Namen.',
  'Removed {{key}} from {{scope}} settings.':
    '{{key}} aus den {{scope}}-Einstellungen entfernt.',
  '"{{target}}" matches more than one hook: {{candidates}}':
    '"{{target}}" passt zu mehr als einem Hook: {{candidates}}',
  'No hook matches "{{target}}".': 'Kein Hook passt zu "{{target}}".',
  'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).':
    'Hook-Zustand: {{total}} konfiguriert, {{broken}} defekt, {{warning}} Warnung(en).',
  'No hook problems found.': 'Keine Hook-Probleme gefunden.',
  'Disable: /hooks disable {{key}}': 'Deaktivieren: /hooks disable {{key}}',
  'Disable every broken hook: /hooks disable --broken':
    'Alle defekten Hooks deaktivieren: /hooks disable --broken',
  'No broken hooks found.': 'Keine defekten Hooks gefunden.',
  'Disabled {{count}} broken hook(s) in user settings.':
    '{{count}} defekte Hooks in den Benutzereinstellungen deaktiviert.',
  'A target is required, or use --broken or --all.':
    'Ein Ziel ist erforderlich, oder verwenden Sie --broken oder --all.',
  'Added {{key}} to hooks.disabled in user settings.':
    '{{key}} zu hooks.disabled in den Benutzereinstellungen hinzugefügt.',
  'disableAllHooks set to false in user settings.':
    'disableAllHooks in den Benutzereinstellungen auf false gesetzt.',
  'Another scope overrides disableAllHooks with false.':
    'Ein anderer Bereich überschreibt disableAllHooks mit false.',
  'disableAllHooks set to true in user settings.':
    'disableAllHooks in den Benutzereinstellungen auf true gesetzt.',
  'Another scope still sets disableAllHooks: true.':
    'Ein anderer Bereich setzt weiterhin disableAllHooks: true.',
  'A target is required, or use --all.':
    'Ein Ziel ist erforderlich, oder verwenden Sie --all.',
  'Still disabled by hooks.disabled in: {{scopes}}.':
    'Weiterhin deaktiviert durch hooks.disabled in: {{scopes}}.',
  'Failed to update hooks: {{error}}':
    'Hooks konnten nicht aktualisiert werden: {{error}}',
  'Hook definitions reloaded.': 'Hook-Definitionen neu geladen.',
  'Hooks were saved, but reloading failed: {{error}}':
    'Hooks wurden gespeichert, aber das Neuladen ist fehlgeschlagen: {{error}}',
  'Session hooks cannot be toggled: they are registered for this session only.':
    'Sitzungs-Hooks können nicht umgeschaltet werden: Sie sind nur für diese Sitzung registriert.',
  'Hook enabled in {{scopes}} settings.':
    'Hook in den {{scopes}}-Einstellungen aktiviert.',
  'Hook disabled in {{scopes}} settings.':
    'Hook in den {{scopes}}-Einstellungen deaktiviert.',
  'Changed hooks.disabled in {{scopes}} settings.':
    'hooks.disabled in den {{scopes}}-Einstellungen geändert.',
  'All hooks are disabled by disableAllHooks.':
    'Alle Hooks sind durch disableAllHooks deaktiviert.',
  'Workspace is untrusted: its hooks are listed but do not run.':
    'Der Arbeitsbereich ist nicht vertrauenswürdig: seine Hooks werden aufgelistet, aber nicht ausgeführt.',
  'All hooks are still disabled by disableAllHooks: true.':
    'Alle Hooks sind weiterhin durch disableAllHooks: true deaktiviert.',
  'Failed to toggle hook: {{error}}':
    'Hook konnte nicht umgeschaltet werden: {{error}}',
  'disabled (hooks.disabled)': 'deaktiviert (hooks.disabled)',
  'disabled (enabled: false)': 'deaktiviert (enabled: false)',
  'Project hook settings are not available in this session.':
    'Projekt-Hook-Einstellungen sind in dieser Sitzung nicht verfügbar.',
  'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Dieser Hook ist durch "enabled": false in der Erweiterungsdefinition deaktiviert; bearbeiten Sie die Hook-Datei der Erweiterung, um ihn wieder zu aktivieren.',
  'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Dieser Hook ist durch "enabled": false in seiner Definition deaktiviert; bearbeiten Sie settings.json, um ihn wieder zu aktivieren.',
  'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Weiterhin deaktiviert durch "enabled": false in der Erweiterungsdefinition; bearbeiten Sie die Hook-Datei der Erweiterung, um ihn wieder zu aktivieren.',
  'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Weiterhin deaktiviert durch "enabled": false in seiner Definition; bearbeiten Sie settings.json, um ihn wieder zu aktivieren.',
  'Space or d to toggle · Enter to select · Esc to go back':
    'Leertaste oder d zum Umschalten · Enter zum Auswählen · Esc zum Zurückgehen',
  'Health:': 'Zustand:',
  'Press Space or d to toggle this hook.':
    'Drücken Sie die Leertaste oder d, um diesen Hook umzuschalten.',
  'Space or d to toggle · Esc to go back':
    'Leertaste oder d zum Umschalten · Esc zum Zurückgehen',
  'To add or modify hooks, edit settings.json directly or ask Qwen Code.':
    'Um Hooks hinzuzufügen oder zu ändern, bearbeiten Sie settings.json direkt oder fragen Sie Qwen Code.',
  'Memories are advisory context, not enforced rules. Use /permissions for rules that must be enforced.':
    'Erinnerungen sind unverbindlicher Kontext und keine erzwungenen Regeln. Verwenden Sie /permissions für Regeln, die erzwungen werden müssen.',
  'advisory context only; use /permissions for enforced rules':
    'nur unverbindlicher Kontext; für erzwungene Regeln /permissions verwenden',
  'PR dependency set: {{delivery}} → {{upstream}}':
    'PR-Abhängigkeit gesetzt: {{delivery}} → {{upstream}}',
  'PR dependency cleared: {{delivery}}':
    'PR-Abhängigkeit entfernt: {{delivery}}',
  'PR dependencies are supported only for GitHub HTTPS pull request URLs.':
    'PR-Abhängigkeiten werden nur für GitHub-HTTPS-Pull-Request-URLs unterstützt.',
  'A PR cannot depend on itself.':
    'Ein PR kann nicht von sich selbst abhängen.',
  'Cannot set a dependency on a review or verify PR.':
    'Für einen Review- oder Verify-PR kann keine Abhängigkeit gesetzt werden.',
  'Multiple bindings match PR #{{number}}; cannot choose a dependency target.':
    'Mehrere Bindungen entsprechen PR #{{number}}; kein Abhängigkeitsziel auswählbar.',
  'Failed to update PR dependency: {{message}}':
    'PR-Abhängigkeit konnte nicht aktualisiert werden: {{message}}',
  'PR dependency conflict. Refresh with /pr before retrying.':
    'Konflikt bei der PR-Abhängigkeit. Aktualisieren Sie die Liste mit /pr und versuchen Sie es erneut.',
  'Failed to update PR dependency.':
    'PR-Abhängigkeit konnte nicht aktualisiert werden.',
};
