/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Traduccions en català per al CLI de Qwen Code per Jordi Mas i Hernàndez <jmas@softcatala.org>

export default {
  'Reads outside the workspace require manual approval in AUTO mode.':
    'En mode automàtic, llegir fora de l’espai de treball requereix aprovació manual.',
  'Writes outside the workspace require manual approval in AUTO mode.':
    'En mode automàtic, escriure fora de l’espai de treball requereix aprovació manual.',
  'Commands outside the workspace require manual approval in AUTO mode.':
    'En mode automàtic, executar ordres fora de l’espai de treball requereix aprovació manual.',
  'Rewriting a commit requires manual approval in AUTO mode.':
    'En mode automàtic, reescriure un commit requereix aprovació manual.',
  'Auto mode previously blocked this exact action. Review it manually.':
    'El mode automàtic ja ha blocat aquesta mateixa acció. Reviseu-la manualment.',
  'Auto mode reached its consecutive denial limit on this action{{detail}}. Review it manually.':
    'El mode automàtic ha arribat al límit de denegacions consecutives per a aquesta acció{{detail}}. Reviseu-la manualment.',
  'Auto mode reached its session denial limit{{detail}}. Review it manually.':
    'El mode automàtic ha arribat al límit de denegacions de la sessió{{detail}}. Reviseu l’acció manualment.',
  'Auto mode could not classify consecutive actions. Review this action manually.':
    'El mode automàtic no ha pogut classificar diverses accions consecutives. Reviseu aquesta acció manualment.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.":
    'El mode automàtic no ha pogut classificar aquesta acció{{detail}}. Reviseu-la manualment. Per continuar sense el classificador, es recomana canviar al mode predeterminat.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually.":
    'El mode automàtic no ha pogut classificar aquesta acció{{detail}}. Reviseu-la manualment.',
  'Media upload failed. No video generation request was sent.':
    'No s’ha pogut pujar el fitxer multimèdia. No s’ha enviat cap sol·licitud de generació de vídeo.',
  'Video submission timed out.':
    'S’ha esgotat el temps d’espera de l’enviament del vídeo.',
  'Invalid JSON response. Check the Base URL and video protocol.':
    'Resposta JSON no vàlida. Comprova l’URL base i el protocol de vídeo.',
  'Video service quota or balance exhausted. Check your credits and billing.':
    'S’ha exhaurit la quota o el saldo del servei de vídeo. Comproveu els crèdits i la facturació.',
  'Reopen this session to resume tracking.':
    'Torneu a obrir la sessió per reprendre el seguiment.',
  'Reopen this session to resume downloading.':
    'Torneu a obrir la sessió per reprendre la baixada.',
  'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.':
    'Resposta d’estat de vídeo no vàlida. Comproveu l’URL base i el protocol de vídeo i torneu a obrir la sessió.',
  'Video task {{taskId}} completed.': 'Tasca de vídeo {{taskId}} completada.',
  'Video task {{taskId}} partially completed.':
    'Tasca de vídeo {{taskId}} completada parcialment.',
  'Video task {{taskId}} failed.': 'Ha fallat la tasca de vídeo {{taskId}}.',
  'Browse files with /artifacts.': 'Exploreu els fitxers amb /artifacts.',
  'Video file': 'Fitxer de vídeo',
  'Last frame': 'Últim fotograma',
  'No failed video download to retry.':
    'No hi ha baixades de vídeo fallides per tornar a intentar.',
  'Video download retry started.': 'S’ha reiniciat la baixada del vídeo.',
  'Could not retry the video download.':
    'No s’ha pogut tornar a baixar el vídeo.',
  'No background tasks.': 'No hi ha tasques en segon pla.',
  'Background tasks ({{count}} total)':
    'Tasques en segon pla ({{count}} en total)',
  'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.':
    'Consell: amb el camp buit, premeu ↓ per seleccionar les tasques al peu i després Retorn per veure els detalls i el progrés en directe.',
  videos: 'vídeos',
  'text to video': 'text a vídeo',
  'frames to video': 'fotogrames a vídeo',
  'reference to video': 'referència a vídeo',
  'video editing': 'edició de vídeo',
  'video extension': 'extensió de vídeo',
  submitting: 's’està enviant',
  submission_unknown: 'enviament sense confirmar',
  queued: 'a la cua',
  running: 'en execució',
  downloading: 's’està baixant',
  download_failed: 'ha fallat la baixada',
  publishing: 's’està publicant',
  partial: 'completada parcialment',
  completed: 'completada',
  failed: 'ha fallat',
  unavailable: 'no disponible',
  paused: 'en pausa',
  pending: 'pendent',
  saved: 'desat',
  registered: 'registrat',
  '1 task done': '1 tasca completada',
  '{{count}} tasks done': '{{count}} tasques completades',
  'Video generation failed or was canceled.':
    'La generació del vídeo ha fallat o s’ha cancel·lat.',
  'Remote video task is no longer available.':
    'La tasca de vídeo remota ja no està disponible.',
  'Video saved. Last frame unavailable.':
    'S’ha desat el vídeo. L’últim fotograma no està disponible.',
  'Last frame saved. Video unavailable.':
    'S’ha desat l’últim fotograma. El vídeo no està disponible.',
  'Some generated files could not be downloaded.':
    'No s’han pogut baixar alguns fitxers generats.',
  'Video task tracking paused. Reopen this session to retry.':
    'S’ha aturat el seguiment del vídeo. Torneu a obrir la sessió per tornar-ho a provar.',
  'Restore the original video route and credentials to resume.':
    'Restaureu la configuració de vídeo i les credencials originals per continuar.',
  'Restore video service authorization to resume.':
    'Restaureu l’autorització del servei de vídeo per continuar.',
  'Status temporarily unavailable. Retrying.':
    'Estat temporalment no disponible. S’està tornant a provar.',
  'File saved. Reopen this session to retry artifact registration.':
    'S’ha desat el fitxer. Torneu a obrir la sessió per tornar a registrar l’artefacte.',
  'Saved output is missing or has changed.':
    'Falta el fitxer desat o ha canviat.',
  'File saved. Retrying artifact registration.':
    'S’ha desat el fitxer. S’està tornant a registrar l’artefacte.',
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.':
    'Enviament sense confirmar. No s’ha rebut l’identificador de la tasca del proveïdor. El seguiment en segon pla està inactiu. Consulteu el proveïdor abans de tornar-la a enviar.',
  Artifacts: 'Artefactes',
  'Browse files produced across workspace sessions':
    'Explora els fitxers generats a les sessions de l’espai de treball',
  'Current session': 'Sessió actual',
  'Previous sessions': 'Sessions anteriors',
  '↑↓ Select · Enter Open · Space Preview · Esc Close':
    '↑↓ Selecciona · Retorn Obre · Espai Previsualitza · Esc Tanca',
  '↑↓ Select · Enter Open · Esc Back':
    '↑↓ Selecciona · Retorn Obre · Esc Torna',
  'Esc Back': 'Esc Torna',
  'Loading artifacts…': 'S’estan carregant els artefactes…',
  'No matching artifacts': 'Cap artefacte coincident',
  'No artifacts in this workspace':
    'No hi ha artefactes en aquest espai de treball',
  'Some sessions could not be read.': 'No s’han pogut llegir algunes sessions.',
  'Artifacts are unavailable in this workspace.':
    'Els artefactes no estan disponibles en aquest espai de treball.',
  'File changed or unavailable. Check the original path and file type.':
    'El fitxer ha canviat o no està disponible. Comproveu el camí original i el tipus de fitxer.',
  'Opening files requires a local desktop.':
    'Cal un escriptori local per obrir fitxers.',
  'Could not open this file. Check the path and default application.':
    'No s’ha pogut obrir el fitxer. Comproveu el camí i l’aplicació predeterminada.',
  'PNG preview unavailable. Press Esc, then Enter to open locally.':
    'No es pot previsualitzar el PNG. Premeu Esc i després Retorn per obrir-lo localment.',
  'toolDisplayName.VideoGen': 'Generació de vídeo',
  Usage: 'Ús',
  Account: 'Compte',
  'Subscription plan': 'Pla de subscripció',
  'Remaining credits': 'Crèdits restants',
  'Credits exhausted': 'Crèdits esgotats',
  'Estimated weekly reset': 'Reinici setmanal previst',
  'Weekly reset': 'Reinici setmanal',
  user: 'usuari',
  assistant: 'assistent',
  thinking: 'raonament',
  task: 'tasca',
  compaction: 'compressió',
  info: 'informació',
  warning: 'avís',
  retry: 'reintent',
  'stop-hook': 'ganxo d’aturada',
  'away-recap': 'resum d’absència',
  'user-shell': 'ordre de l’usuari',
  advisor: 'assessor',
  'arena-agent': 'agent d’arena',
  'arena-session': 'sessió d’arena',
  goal: 'objectiu',
  'Protected input': 'Entrada protegida',
  'Focused input. Cursor: {{position}}':
    'Entrada amb focus. Cursor: {{position}}',
  'Unfocused input.': 'Entrada sense focus.',
  'Focused Prompt: {{value}}': 'Indicació amb focus: {{value}}',
  'Prompt: {{value}}': 'Indicació: {{value}}',
  'Focused Input: {{value}}': 'Entrada amb focus: {{value}}',
  'Input: {{value}}': 'Entrada: {{value}}',
  'Placeholder: {{value}}': 'Text de mostra: {{value}}',
  'Cursor: {{position}}': 'Cursor: {{position}}',
  'Selected {{value}}': 'Seleccionat {{value}}',
  'Disabled {{value}}': 'Desactivat {{value}}',
  'Focused Toggle on: {{value}}': 'Amb focus, opció activada: {{value}}',
  'Focused Toggle off: {{value}}': 'Amb focus, opció desactivada: {{value}}',
  'Toggle on: {{value}}': 'Opció activada: {{value}}',
  'Toggle off: {{value}}': 'Opció desactivada: {{value}}',
  'Conversation cleared.': 'Conversa esborrada.',
  '{{role}}: {{value}}': '{{role}}: {{value}}',
  'Revision {{value}}': 'Revisió {{value}}',
  Dialog: 'Diàleg',
  'Dialog closed. Focus: prompt.': 'Diàleg tancat. Focus: indicació.',
  'Dialog closed.': 'Diàleg tancat.',
  'Waiting for confirmation': 'Esperant confirmació',
  'Working. Escape to cancel.': 'En curs. Escape per cancel·lar.',
  'History items {{start}}-{{end}} of {{total}}':
    'Historial {{start}}-{{end}} de {{total}}.',
  'Worktree: {{value}}': 'Arbre de treball: {{value}}',
  'Workflow mode: on': 'Mode de flux de treball: activat',
  'Workflow mode: on (unavailable)':
    'Mode de flux de treball: activat (no disponible)',
  'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.':
    'Maj+Amunt/Avall o PageUp/PageDown per llegir; Ctrl+Home/End per al primer/més recent.',
  'Generated UI': 'Generated UI',
  'Enable bundled Generated UI in supported local sessions. Restart the owning session to apply changes.':
    'Activa el Generated UI integrat a les sessions locals compatibles. Reinicieu la sessió corresponent per aplicar els canvis.',

  // ============================================================================
  // Ajuda / Components de la interfície
  // ============================================================================
  '↑ to manage attachments': '↑ per gestionar els adjunts',
  '← → select, Delete to remove, ↓ to exit':
    '← → seleccionar, Delete per eliminar, ↓ per sortir',
  'Attachments: ': 'Adjunts: ',
  'Basics:': 'Bàsic:',
  'Add context': 'Afegeix context',
  'Use {{symbol}} to specify files for context (e.g., {{example}}) to target specific files or folders.':
    'Useu {{symbol}} per especificar fitxers de context (p. ex., {{example}}) per seleccionar fitxers o carpetes específics.',
  '@': '@',
  '@src/myFile.ts': '@src/myFile.ts',
  'Shell mode': 'Mode shell',
  'YOLO mode': 'Mode YOLO',
  'Auto mode': 'Mode auto',
  'auto_mode.entry_notice':
    "Mode auto activat.\n   Un classificador LLM avalua cada crida d'eina — les accions segures s'aproven automàticament,\n   les arriscades es bloquegen. Sortiu: Shift+Tab o /approval-mode default.",
  'plan mode': 'mode de planificació',
  'auto-accept edits': 'acceptació automàtica de canvis',
  'Accepting edits': 'Acceptant canvis',
  '(shift + tab to cycle)': '(Shift + Tab per canviar)',
  '(tab to cycle)': '(Tab per canviar)',
  'Execute shell commands via {{symbol}} (e.g., {{example1}}) or use natural language (e.g., {{example2}}).':
    'Executeu ordres shell amb {{symbol}} (p. ex., {{example1}}) o useu el llenguatge natural (p. ex., {{example2}}).',
  '!': '!',
  '!npm run start': '!npm run start',
  'start server': 'iniciar el servidor',
  'Commands:': 'Ordres:',
  'shell command': 'ordre shell',
  'Model Context Protocol command (from external servers)':
    'Ordre del protocol de context del model (des de servidors externs)',
  'Keyboard Shortcuts:': 'Dreceres de teclat:',
  'Toggle this help display': 'Mostra/amaga aquesta ajuda',
  'Toggle shell mode': 'Commuta el mode shell',
  'Open command menu': "Obre el menú d'ordres",
  'Add file context': 'Afegeix context de fitxer',
  'Accept suggestion / Autocomplete': 'Accepta el suggeriment / autocompleta',
  'Reverse search history': "Cerca inversa a l'historial",
  'Press ? again to close': 'Premeu ? de nou per tancar',
  'for shell mode': 'per al mode shell',
  'for commands': 'per a les ordres',
  'for file paths': 'per als camins de fitxers',
  'to clear input': "per esborrar l'entrada",
  'to cycle approvals': 'per canviar les aprovacions',
  'to quit': 'per sortir',
  'for newline': 'per a nova línia',
  'to clear screen': 'per netejar la pantalla',
  'to search history': "per cercar a l'historial",
  'to paste images': 'per enganxar imatges',
  'for external editor': 'per a editor extern',
  'to expand details': 'per expandir els detalls',
  'Jump through words in the input': "Salta entre paraules a l'entrada",
  'Close dialogs, cancel requests, or quit application':
    "Tanca els diàlegs, cancel·la les peticions o surt de l'aplicació",
  'New line': 'Nova línia',
  'New line (Alt+Enter works for certain linux distros)':
    'Nova línia (Alt+Return funciona en certes distribucions de Linux)',
  'Clear the screen': 'Neteja la pantalla',
  'Open input in external editor': "Obre l'entrada en un editor extern",
  'Send message': 'Envia el missatge',
  'Initializing...': 'Inicialitzant...',
  'Connecting to MCP servers... ({{connected}}/{{total}})':
    'Connectant a MCP servers... ({{connected}}/{{total}})',
  'Type your message or @path/to/file':
    'Escriviu el vostre missatge o @camí/al/fitxer',
  '? for shortcuts': '? per a dreceres',
  'Pasting…': 'Enganxant…',
  "Press 'i' for INSERT mode and 'Esc' for NORMAL mode.":
    "Premeu 'i' per al mode INSERCIÓ i 'Esc' per al mode NORMAL.",
  'Cancel operation / Clear input (double press)':
    'Cancel·lar operació / Esborrar entrada (doble premuda)',
  'Cycle approval modes': "Commuta els modes d'aprovació",
  'Cycle through your prompt history': "Navega per l'historial de missatges",
  'For a full list of shortcuts, see {{docPath}}':
    'Per a una llista completa de dreceres, vegeu {{docPath}}',
  'docs/keyboard-shortcuts.md': 'docs/keyboard-shortcuts.md',
  'for help on Qwen Code': 'per a ajuda sobre Qwen Code',
  'show version info': 'mostra la informació de la versió',
  'submit a bug report': "envia un informe d'error",
  Status: 'Estat',

  // ============================================================================
  // Informació del sistema
  // ============================================================================
  'Qwen Code': 'Qwen Code',
  Runtime: "Entorn d'execució",
  OS: 'SO',
  Auth: 'Autenticació',
  Model: 'Model',
  'Fast Model': 'Model ràpid',
  Sandbox: 'Entorn aïllat',
  'Session ID': 'ID de sessió',
  'Base URL': 'Base URL',
  Proxy: 'Proxy',
  'Memory Usage': 'Ús de memòria',
  'IDE Client': 'Client IDE',

  // ============================================================================
  // Ordres - General
  // ============================================================================
  'Analyzes the project and creates a tailored QWEN.md file.':
    'Analitza el projecte i crea un fitxer QWEN.md personalitzat.',
  'List available Qwen Code tools. Usage: /tools [desc]':
    'Llista les eines disponibles de Qwen Code. Ús: /tools [desc]',
  'Open the skills panel (browse, search, toggle, pick).':
    "Obre el panell d'habilitats (explorar, cercar, activar, triar).",
  'Manage Skills': 'Gestiona les habilitats',
  'Skills configuration saved.': "Configuració d'habilitats desada.",
  'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.':
    "Configuració d'habilitats desada, però l'actualització ha fallat: {{error}}. Reinicia per assegurar-te que el nou estat s'apliqui.",
  'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.':
    "L'espai de treball no és de confiança; els paràmetres de l'espai de treball s'ignoren a la configuració fusionada. Executa /trust primer, o edita ~/.qwen/settings.json directament per gestionar habilitats a l'àmbit d'usuari.",
  'SkillManager not available.': 'SkillManager no disponible.',
  'Loading skills…': 'Carregant habilitats…',
  'Failed to load skills: {{error}}':
    'No s’han pogut carregar les habilitats: {{error}}',
  'Failed to save skills configuration: {{error}}':
    "No s'ha pogut desar la configuració d'habilitats: {{error}}",
  'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.':
    'Totes les habilitats disponibles estan desactivades. Edita ~/.qwen/settings.json o .qwen/settings.json (skills.disabled) per tornar-les a activar.',
  'Press esc to close.': 'Premeu Esc per tancar.',
  '{{count}} skills · ': '{{count}} habilitats · ',
  '{{matched}} / {{total}} skills · ': '{{matched}} / {{total}} habilitats · ',
  'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope':
    "Espai alterna · Return tria (omple l'entrada) · Esc desa i surt · àmbit d'espai de treball",
  'Search:': 'Cerca:',
  'type to filter…': 'escriviu per filtrar…',
  'No skills are currently available.':
    'No hi ha habilitats disponibles actualment.',
  'No skills match the search.': 'Cap habilitat coincideix amb la cerca.',
  'Locked by settings entries you cannot toggle here:':
    'Bloquejades per entrades de paràmetres (aquí no es poden commutar):',
  '{{count}} locked not shown': '{{count}} habilitats bloquejades no mostrades',
  'higher scope': 'àmbit superior',
  '  {{name}} {{description}}  [locked: {{scope}}]':
    '  {{name}} {{description}}  [bloquejada: {{scope}}]',
  '↑/↓ navigate · backspace edits search':
    '↑/↓ navega · Retrocés edita la cerca',
  Bundled: 'Integrada',
  'Available Qwen Code CLI tools:': 'Eines del CLI de Qwen Code disponibles:',
  'No tools available': 'No hi ha eines disponibles',
  'View or change the approval mode for tool usage':
    "Mostra o canvia el mode d'aprovació per a l'ús d'eines",
  'Invalid approval mode "{{arg}}". Valid modes: {{modes}}':
    'Mode d\'aprovació no vàlid "{{arg}}". Modes vàlids: {{modes}}',
  'Approval mode set to "{{mode}}"': 'Mode d\'aprovació establert a "{{mode}}"',
  'View or change the language setting':
    "Mostra o canvia la configuració d'idioma",
  'List background tasks (text dump — interactive dialog opens via the footer pill)':
    "Llista les tasques en segon pla (sortida de text; el diàleg interactiu es pot obrir des de l'indicador del peu de pàgina)",
  'Delete a previous session': 'Suprimeix una sessió anterior',
  'Run installation and environment diagnostics':
    "Executa els diagnòstics d'instal·lació i d'entorn",
  'Browse dynamic model catalogs and choose which models stay enabled locally':
    'Explora els catàlegs dinàmics de models i permet triar quins models continuen activats localment',
  'Generate a one-line session recap now':
    'Genera ara un resum de la sessió en una sola línia',
  'Rename the current conversation. --auto lets the fast model pick a title.':
    'Canvia el nom de la conversa actual. --auto permet que el model ràpid triï un títol.',
  'Rewind conversation to a previous turn':
    'Rebobina la conversa fins a un torn anterior',
  'Rewind Conversation': 'Rebobina la conversa',
  'No user turns to rewind to.': "No hi ha torns d'usuari per rebobinar.",
  'Rewind to: ': 'Rebobina a: ',
  'Restore code and conversation': 'Restaura el codi i la conversa',
  'Restore conversation only': 'Restaura només la conversa',
  'Restore code only': 'Restaura només el codi',
  'Never mind': 'Tant és',
  'Computing file changes...': "S'estan calculant els canvis als fitxers...",
  'Restoring...': "S'està restaurant...",
  'Restored {{count}} file(s).': "S'han restaurat {{count}} fitxer(s).",
  'Failed to restore files: {{error}}':
    'Error en restaurar els fitxers: {{error}}',
  'Rewind failed: {{error}}': 'Error en retrocedir: {{error}}',
  'Cannot rewind conversation: no active model client.':
    'No es pot retrocedir la conversa: cap client de model actiu.',
  'Code restored, but conversation could not be rewound (no active client).':
    'Codi restaurat, però la conversa no s’ha pogut retrocedir (cap client actiu).',
  'Conversation rewound. Edit your prompt and press Enter to continue.':
    'Conversa retrocedida. Editeu la vostra indicació i premeu Return per continuar.',
  'Rewinding does not affect files edited manually or via shell commands.':
    'El retrocés no afecta els fitxers editats manualment o mitjançant ordres de shell.',
  'Cannot rewind to a turn that was compressed. Try a more recent turn.':
    'No es pot retrocedir a un torn que ha estat comprimit. Prova amb un torn més recent.',
  'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.':
    "No es pot retrocedir la conversa a aquest torn: ja no correspon a l'historial del model (per exemple, després d'un reintent). Prova amb un torn més recent.",
  'Cannot safely restore {{files}}. The files changed or their history is incomplete.':
    'No es pot restaurar {{files}} de manera segura. Els fitxers han canviat o tenen un historial incomplet.',
  'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).':
    'La restauració de fitxers no està disponible per a aquest torn (no s’han capturat canvis, o aquest torn és anterior a la sessió actual).',
  '(+{{insertions}} -{{deletions}} in {{count}} file)':
    '(+{{insertions}} -{{deletions}} en {{count}} fitxer)',
  '(+{{insertions}} -{{deletions}} in {{count}} files)':
    '(+{{insertions}} -{{deletions}} en {{count}} fitxers)',
  'Failed to restore {{count}} file(s): {{files}}':
    'Error en restaurar {{count}} fitxer(s): {{files}}',
  'Cannot restore files: this turn was created before file checkpointing was enabled.':
    'No es poden restaurar els fitxers: aquest torn es va crear abans que el punt de control de fitxers estigués habilitat.',
  'No files needed to be restored.': 'Cap fitxer necessitava restauració.',
  '↑↓ to navigate · Enter to select · Esc to go back':
    '↑↓ per navegar · Return per seleccionar · Esc per tornar',
  '↑↓ to navigate · Enter to select · Esc to cancel':
    '↑↓ per navegar · Return per seleccionar · Esc per cancel·lar',
  'Enter/Y to confirm · Esc/N to go back':
    'Return/Y per confirmar · Esc/N per tornar',
  'change the theme': 'canvia el tema',
  'Select Theme': 'Selecciona el tema',
  Preview: 'Previsualització',
  '(Use Enter to select, Tab to configure scope)':
    "(Useu Return per seleccionar, Tab per configurar l'àmbit)",
  '(Use Enter to apply scope, Tab to go back)':
    "(Useu Return per aplicar l'àmbit, Tab per tornar enrere)",
  'Theme configuration unavailable due to NO_COLOR env variable.':
    "La configuració del tema no està disponible degut a la variable d'entorn NO_COLOR.",
  'Theme "{{themeName}}" not found.': 'Tema "{{themeName}}" no trobat.',
  'Theme "{{themeName}}" not found in selected scope.':
    'Tema "{{themeName}}" no trobat en l\'àmbit seleccionat.',
  'Clear conversation history and free up context':
    "Esborra l'historial de la conversa i allibera context",
  'Compresses the context by replacing it with a summary.':
    'Comprimeix el context substituint-lo per un resum.',
  'open full Qwen Code documentation in your browser':
    'obre la documentació completa de Qwen Code al navegador',
  'Configuration not available.': 'Configuració no disponible.',
  'Connect an LLM provider': "Connecta un proveïdor d'LLM",
  // ============================================================================
  // Ordres - Agents
  // ============================================================================
  'Manage subagents for specialized task delegation.':
    'Gestiona els subagents per a la delegació de tasques especialitzades.',
  'Manage existing subagents (view, edit, delete).':
    'Gestiona els subagents existents (visualització, edició, supressió).',
  'Create a new subagent with guided setup.':
    'Crea un nou subagent amb configuració guiada.',

  // ============================================================================
  // Agents - Diàleg de gestió
  // ============================================================================
  Agents: 'Agents',
  'Choose Action': 'Trieu una acció',
  'Edit {{name}}': 'Edita {{name}}',
  'Edit Tools: {{name}}': 'Edita les eines: {{name}}',
  'Edit Color: {{name}}': 'Edita el color: {{name}}',
  'Delete {{name}}': 'Suprimeix {{name}}',
  'Unknown Step': 'Pas desconegut',
  'Esc to close': 'Esc per tancar',
  Transcript: 'Transcripció',
  'Read {{count}} file': 'Ha llegit {{count}} fitxer',
  'Read {{count}} files': 'Ha llegit {{count}} fitxers',
  'Reading {{count}} file': 'Llegint {{count}} fitxer',
  'Reading {{count}} files': 'Llegint {{count}} fitxers',
  'Edited {{count}} file': 'Ha editat {{count}} fitxer',
  'Edited {{count}} files': 'Ha editat {{count}} fitxers',
  'Editing {{count}} file': 'Editant {{count}} fitxer',
  'Editing {{count}} files': 'Editant {{count}} fitxers',
  'Wrote {{count}} file': 'Ha escrit {{count}} fitxer',
  'Wrote {{count}} files': 'Ha escrit {{count}} fitxers',
  'Writing {{count}} file': 'Escrivint {{count}} fitxer',
  'Writing {{count}} files': 'Escrivint {{count}} fitxers',
  'Searched {{count}} pattern': 'Ha cercat {{count}} patró',
  'Searched {{count}} patterns': 'Ha cercat {{count}} patrons',
  'Searching {{count}} pattern': 'Cercant {{count}} patró',
  'Searching {{count}} patterns': 'Cercant {{count}} patrons',
  'Listed {{count}} directory': 'Ha llistat {{count}} directori',
  'Listed {{count}} directories': 'Ha llistat {{count}} directoris',
  'Listing {{count}} directory': 'Llistant {{count}} directori',
  'Listing {{count}} directories': 'Llistant {{count}} directoris',
  'Ran {{count}} command': 'Ha executat {{count}} ordre',
  'Ran {{count}} commands': 'Ha executat {{count}} ordres',
  'Running {{count}} command': 'Executant {{count}} ordre',
  'Running {{count}} commands': 'Executant {{count}} ordres',
  'Ran {{count}} agent': 'Ha executat {{count}} agent',
  'Ran {{count}} agents': 'Ha executat {{count}} agents',
  'Running {{count}} agent': 'Executant {{count}} agent',
  'Running {{count}} agents': 'Executant {{count}} agents',
  'Used {{count}} tool': 'Ha utilitzat {{count}} eina',
  'Used {{count}} tools': 'Ha utilitzat {{count}} eines',
  'Using {{count}} tool': 'Utilitzant {{count}} eina',
  'Using {{count}} tools': 'Utilitzant {{count}} eines',
  'Enter to select, ↑↓ to navigate, Esc to close':
    'Return per seleccionar, ↑↓ per navegar, Esc per tancar',
  'Esc to go back': 'Esc per tornar enrere',
  'Enter to confirm, Esc to cancel': 'Return per confirmar, Esc per cancel·lar',
  'Enter to select, ↑↓ to navigate, Esc to go back':
    'Return per seleccionar, ↑↓ per navegar, Esc per tornar enrere',
  'Enter to submit, Esc to go back': 'Return per enviar, Esc per tornar enrere',
  'Invalid step: {{step}}': 'Pas no vàlid: {{step}}',
  'No subagents found.': "No s'han trobat subagents.",
  "Use '/agents create' to create your first subagent.":
    "Useu '/agents create' per crear el vostre primer subagent.",
  '(built-in)': '(integrat)',
  '(overridden by project level agent)':
    '(sobreescrit per un agent de nivell de projecte)',
  'Project Level ({{path}})': 'Nivell de projecte ({{path}})',
  'User Level ({{path}})': "Nivell d'usuari ({{path}})",
  'Built-in Agents': 'Agents integrats',
  'Extension Agents': "Agents d'extensió",
  'Using: {{count}} agents': 'En ús: {{count}} agents',
  'View Agent': "Visualitza l'agent",
  'Edit Agent': "Edita l'agent",
  'Delete Agent': "Suprimeix l'agent",
  Back: 'Enrere',
  'No agent selected': 'Cap agent seleccionat',
  'File Path: ': 'Camí del fitxer: ',
  'Tools: ': 'Eines: ',
  'Color: ': 'Color: ',
  'Description:': 'Descripció:',
  'System Prompt:': 'Missatge del sistema:',
  'Open in editor': "Obre a l'editor",
  'Edit tools': 'Edita les eines',
  'Edit color': 'Edita el color',
  '✗ Error:': '✗ Error:',
  'Are you sure you want to delete agent "{{name}}"?':
    'Esteu segur que voleu suprimir l\'agent "{{name}}"?',

  // ============================================================================
  // Agents - Assistent de creació
  // ============================================================================
  'Project Level (.qwen/agents/)': 'Nivell de projecte (.qwen/agents/)',
  'User Level (~/.qwen/agents/)': "Nivell d'usuari (~/.qwen/agents/)",
  '✓ Subagent Created Successfully!': '✓ Subagent creat correctament!',
  'Subagent "{{name}}" has been saved to {{level}} level.':
    'El subagent "{{name}}" s\'ha desat al nivell {{level}}.',
  'Name: ': 'Nom: ',
  'Location: ': 'Ubicació: ',
  '✗ Error saving subagent:': '✗ Error en desar el subagent:',
  'Warnings:': 'Advertències:',
  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent':
    'El nom "{{name}}" ja existeix al nivell {{level}} - sobreescriurà el subagent existent',
  'Name "{{name}}" exists at user level - project level will take precedence':
    'El nom "{{name}}" existeix al nivell d\'usuari - el nivell de projecte tindrà prioritat',
  'Name "{{name}}" exists at project level - existing subagent will take precedence':
    'El nom "{{name}}" existeix al nivell de projecte - el subagent existent tindrà prioritat',
  'Description is over {{length}} characters':
    'La descripció supera els {{length}} caràcters',
  'System prompt is over {{length}} characters':
    'El missatge del sistema supera els {{length}} caràcters',
  'Step {{n}}: Choose Location': 'Pas {{n}}: Triar ubicació',
  'Step {{n}}: Choose Generation Method':
    'Pas {{n}}: Triar mètode de generació',
  'Generate with Qwen Code (Recommended)': 'Generar amb Qwen Code (Recomanat)',
  'Manual Creation': 'Creació manual',
  'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)':
    "Descriviu què ha de fer aquest subagent i quan s'ha d'usar. (Sigueu exhaustiu per obtenir els millors resultats)",
  'e.g., Expert code reviewer that reviews code based on best practices...':
    'p. ex., Revisor de codi expert que revisa el codi seguint les millors pràctiques...',
  'Generating subagent configuration...':
    'Generant la configuració del subagent...',
  'Failed to generate subagent: {{error}}':
    'Error en generar el subagent: {{error}}',
  'Step {{n}}: Describe Your Subagent':
    'Pas {{n}}: Descriure el vostre subagent',
  'Step {{n}}: Enter Subagent Name': 'Pas {{n}}: Introduir el nom del subagent',
  'Step {{n}}: Enter System Prompt':
    'Pas {{n}}: Introduir el missatge del sistema',
  'Step {{n}}: Enter Description': 'Pas {{n}}: Introduir la descripció',
  'Step {{n}}: Select Tools': 'Pas {{n}}: Seleccionar eines',
  'All Tools (Default)': 'Totes les eines (per defecte)',
  'All Tools': 'Totes les eines',
  'Read-only Tools': 'Eines de només lectura',
  'Read & Edit Tools': 'Eines de lectura i edició',
  'Read & Edit & Execution Tools': 'Eines de lectura, edició i execució',
  'All tools selected, including MCP tools':
    'Totes les eines seleccionades, inclosos MCP tools',
  'Selected tools:': 'Eines seleccionades:',
  'Read-only tools:': 'Eines de només lectura:',
  'Edit tools:': "Eines d'edició:",
  'Execution tools:': "Eines d'execució:",
  'Step {{n}}: Choose Background Color': 'Pas {{n}}: Triar el color de fons',
  'Step {{n}}: Confirm and Save': 'Pas {{n}}: Confirmar i desar',
  'Esc to cancel': 'Esc per cancel·lar',
  'Press Enter to save, e to save and edit, Esc to go back':
    'Premeu Return per desar, e per desar i editar, Esc per tornar enrere',
  'Press Enter to continue, {{navigation}}Esc to {{action}}':
    'Premeu Return per continuar, {{navigation}}Esc per {{action}}',
  cancel: 'cancel·lar',
  'go back': 'tornar enrere',
  '↑↓ to navigate, ': '↑↓ per navegar, ',
  'Enter a clear, unique name for this subagent.':
    'Introduïu un nom clar i únic per a aquest subagent.',
  'e.g., Code Reviewer': 'p. ex., Revisor de codi',
  'Name cannot be empty.': 'El nom no pot estar buit.',
  "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.":
    "Escriviu el missatge del sistema que defineix el comportament d'aquest subagent. Sigueu exhaustiu per obtenir els millors resultats.",
  'e.g., You are an expert code reviewer...':
    'p. ex., Sou un revisor de codi expert...',
  'System prompt cannot be empty.':
    'El missatge del sistema no pot estar buit.',
  'Describe when and how this subagent should be used.':
    "Descriviu quan i com s'ha d'usar aquest subagent.",
  'e.g., Reviews code for best practices and potential bugs.':
    'p. ex., Revisa el codi seguint les millors pràctiques i detectant errors potencials.',
  'Description cannot be empty.': 'La descripció no pot estar buida.',
  'Failed to launch editor: {{error}}': "Error en iniciar l'editor: {{error}}",
  'Failed to save and edit subagent: {{error}}':
    'Error en desar i editar el subagent: {{error}}',

  // ============================================================================
  // Extensions - Diàleg de gestió
  // ============================================================================
  'Manage Extensions': 'Gestiona les extensions',
  'Extension Details': "Detalls de l'extensió",
  'View Extension': "Visualitza l'extensió",
  'Update Extension': "Actualitza l'extensió",
  'Disable Extension': "Desactiva l'extensió",
  'Enable Extension': "Activa l'extensió",
  'Uninstall Extension': "Desinstal·la l'extensió",
  'Select Scope': "Selecciona l'àmbit",
  'User Scope': "Àmbit d'usuari",
  'Workspace Scope': "Àmbit de l'espai de treball",
  'No extensions found.': "No s'han trobat extensions.",
  'Updating...': 'Actualitzant...',
  Unknown: 'Desconegut',
  Error: 'Error',
  'Stopped because': 'Aturat perquè',
  'Version:': 'Versió:',
  'Status:': 'Estat:',
  'Are you sure you want to uninstall extension "{{name}}"?':
    'Esteu segur que voleu desinstal·lar l\'extensió "{{name}}"?',
  'This action cannot be undone.': 'Aquesta acció no es pot desfer.',
  'Extension "{{name}}" updated successfully.':
    'L\'extensió "{{name}}" s\'ha actualitzat correctament.',
  'Name:': 'Nom:',
  'MCP Servers:': 'MCP Servers:',
  'Settings:': 'Configuració:',
  active: 'activa',
  disabled: 'desactivada',
  enabled: 'activada',
  'disabled (bare mode)': 'desactivada (mode mínim)',
  'disabled (safe mode)': 'desactivada (mode segur)',
  'disabled (disableAllHooks)': 'desactivada (disableAllHooks)',
  'disabled (not approved)': 'desactivada (no aprovada)',
  'disabled (rejected)': 'desactivada (rebutjada)',
  'disabled (folder not trusted)': 'desactivada (carpeta no fiable)',
  'disabled (turned off for this session)':
    'desactivada (apagada en aquesta sessió)',
  'View Details': 'Visualitza els detalls',
  'Update failed:': "Error en l'actualització:",
  'Updating {{name}}...': 'Actualitzant {{name}}...',
  'Update complete!': 'Actualització completada!',
  'User (global)': 'Usuari (global)',
  'Workspace (project-specific)': 'Espai de treball (específic del projecte)',
  'Disable "{{name}}" - Select Scope':
    'Desactiva "{{name}}" - Selecciona l\'àmbit',
  'Enable "{{name}}" - Select Scope': 'Activa "{{name}}" - Selecciona l\'àmbit',
  'No extension selected': 'Cap extensió seleccionada',
  '{{count}} extensions installed': '{{count}} extensions instal·lades',
  "Use '/extensions install' to install your first extension.":
    "Useu '/extensions install' per instal·lar la vostra primera extensió.",
  'up to date': 'al dia',
  'update available': 'actualització disponible',
  'checking...': 'comprovant...',
  'not updatable': 'no actualitzable',
  error: 'error',

  // ============================================================================
  // Ordres - General (continuació)
  // ============================================================================
  'View and edit Qwen Code settings':
    'Veure i editar la configuració de Qwen Code',
  Settings: 'Configuració',
  'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.':
    'Per veure els canvis, cal reiniciar Qwen Code. Premeu r per sortir i aplicar els canvis ara.',
  // ============================================================================
  // Etiquetes de configuració
  // ============================================================================
  'Vim Mode': 'Mode Vim',
  'Attribution: commit': 'Atribució: commit',
  'Terminal Bell Notification': 'Notificació de campana del terminal',
  'Enable Usage Statistics': "Activa les estadístiques d'ús",
  Theme: 'Tema',
  'Preferred Editor': 'Editor preferit',
  'Auto-connect to IDE': 'Connexió automàtica a IDE',
  'Debug Keystroke Logging': 'Registre de tecles per a depuració',
  'Language: UI': 'Idioma: Interfície',
  'Language: Model': 'Idioma: Model',
  'Language: Display Translation': 'Idioma: Traducció de la visualització',
  'Output Format': 'Format de sortida',
  'Hide Window Title': 'Amaga el títol de la finestra',
  'Show Status in Title': "Mostra l'estat al títol",
  'Hide Tips': 'Amaga els consells',
  'Show Tool Call Arguments': 'Mostra els arguments de les crides a eines',
  'Show Line Numbers in Code': 'Mostra els números de línia al codi',
  'Show Citations': 'Mostra les cites',
  'Custom Witty Phrases': 'Frases enginyoses personalitzades',
  'Show Welcome Back Dialog': 'Mostra el diàleg de benvinguda',
  'Enable User Feedback': 'Activa les valoracions dels usuaris',
  'How is Qwen doing this session? (optional)':
    'Com va Qwen en aquesta sessió? (opcional)',
  Bad: 'Malament',
  Fine: 'Bé',
  Good: 'Molt bé',
  Dismiss: 'Descarta',
  'Screen Reader Mode': 'Mode de lector de pantalla',
  'Max Session Turns': 'Torns màxims de sessió',
  'Skip Next Speaker Check': 'Omet la comprovació del proper parlant',
  'Skip Startup Context': "Omet el context d'inici",
  'Enable OpenAI Logging': "Activa el registre d'OpenAI",
  'OpenAI Logging Directory': "Directori de registres d'OpenAI",
  Timeout: "Temps d'espera",
  'Max Retries': 'Reintents màxims',
  'Load Memory From Include Directories':
    'Carrega la memòria des dels directoris inclosos',
  'Respect .gitignore': 'Respecta el .gitignore',
  'Respect .qwenignore': 'Respecta el .qwenignore',
  'Enable Recursive File Search': 'Activa la cerca recursiva de fitxers',
  'Interactive Shell (PTY)': 'Shell interactiva (PTY)',
  'Show Color': 'Mostra el color',
  'Auto Accept': 'Acceptació automàtica',
  'Use Ripgrep': 'Usar Ripgrep',
  'Use Builtin Ripgrep': 'Usar Ripgrep integrat',
  'Tool Output Truncation Threshold':
    "Llindar de truncament de la sortida d'eines",
  'Tool Output Truncation Lines': "Línies de truncament de la sortida d'eines",
  'Folder Trust': 'Confiança de carpeta',
  'Tool Schema Compliance': 'Compliment de Tool Schema',
  Unset: 'No definit',
  'Auto (detect from system)': 'Automàtic (detectar del sistema)',
  'Auto (follow user input)': "Automàtic (seguir l'entrada de l'usuari)",
  'Auto (detect terminal theme)': 'Automàtic (detectar el tema del terminal)',
  Auto: 'Automàtic',
  Text: 'Text',
  JSON: 'JSON',
  Plan: 'Planificació',
  'Ask permissions': 'Demanar permisos',
  'Auto Edit': 'Edició automàtica',
  YOLO: 'YOLO',
  'toggle vim mode on/off': 'activa/desactiva el mode Vim',
  'Show model-specific usage statistics.':
    "Mostra les estadístiques d'ús específiques del model.",
  'Show tool-specific usage statistics.':
    "Mostra les estadístiques d'ús específiques de les eines.",
  'Show daily token usage statistics.':
    "Mostra les estadístiques diàries d'ús de tokens.",
  'Show monthly token usage statistics.':
    "Mostra les estadístiques mensuals d'ús de tokens.",
  'Export token usage statistics to CSV or JSON.':
    "Exporta les estadístiques d'ús de tokens a CSV o JSON.",
  'No usage data.': "No hi ha dades d'ús.",
  '{{label}}: {{tokens}} tokens ({{requests}} requests)':
    '{{label}}: {{tokens}} tokens ({{requests}} sol·licituds)',
  'Daily token usage for {{value}}': 'Ús diari de tokens per a {{value}}',
  'Monthly token usage for {{value}}': 'Ús mensual de tokens per a {{value}}',
  'Total: {{tokens}} tokens': 'Total: {{tokens}} tokens',
  'Requests: {{requests}}': 'Sol·licituds: {{requests}}',
  'Breakdown:': 'Desglossament:',
  'Input: {{tokens}}': 'Entrada: {{tokens}}',
  'Output: {{tokens}}': 'Sortida: {{tokens}}',
  'Cached (included in Input): {{tokens}}':
    'Memòria cau (inclosa a l’entrada): {{tokens}}',
  'Thoughts: {{tokens}}': 'Raonament: {{tokens}}',
  'By model:': 'Per model:',
  'By auth type:': "Per tipus d'autenticació:",
  'By model/auth type:': "Per model/tipus d'autenticació:",
  'By source:': 'Per origen:',
  'Failed to load token usage stats: {{error}}':
    "No s'han pogut carregar les estadístiques d'ús de tokens: {{error}}",
  'Expected --format csv or --format json.':
    "S'esperava --format csv o --format json.",
  'Expected a file path after --output.':
    "S'esperava una ruta de fitxer després de --output.",
  'Unexpected argument: {{argument}}': 'Argument inesperat: {{argument}}',
  'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]':
    'Ús: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
  'Token usage export path must be within the project working directory.':
    "La ruta d'exportació de l'ús de tokens ha d'estar dins del directori de treball del projecte.",
  'Export target does not exist: {{path}}':
    "La destinació d'exportació no existeix: {{path}}",
  'Cannot resolve export path within the working directory.':
    "No s'ha pogut resoldre la ruta d'exportació dins del directori de treball.",
  'Could not create a temporary export file.':
    "No s'ha pogut crear un fitxer temporal d'exportació.",
  'Token usage exported to {{format}}: {{path}}':
    'Ús de tokens exportat a {{format}}: {{path}}',
  'Failed to export token usage stats: {{error}}':
    "No s'han pogut exportar les estadístiques d'ús de tokens: {{error}}",
  'Unclosed quote in arguments.': 'Cometes sense tancar als arguments.',
  'Note: generation timing (TTFT/TPS) belongs to generation metrics.':
    'Nota: el temps de generació (TTFT/TPS) pertany a les mètriques de generació.',
  'exit the cli': 'sortir del CLI',
  'Manage workspace directories':
    "Gestiona els directoris de l'espai de treball",
  'Add directories to the workspace. Use comma to separate multiple paths':
    "Afegeix directoris a l'espai de treball. Useu comes per separar múltiples camins",
  'Show all directories in the workspace':
    "Mostra tots els directoris de l'espai de treball",
  'set external editor preference': "estableix la preferència d'editor extern",
  'Select Editor': "Selecciona l'editor",
  'Editor Preference': "Preferència d'editor",
  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.':
    'Aquests editors estan suportats. Cal tenir en compte que alguns editors no es poden usar en mode aïllat.',
  'Your preferred editor is:': 'El vostre editor preferit és:',
  'Manage extensions': 'Gestiona les extensions',
  'Manage installed extensions': 'Gestiona les extensions instal·lades',
  'Disable an extension': 'Desactiva una extensió',
  'Enable an extension': 'Activa una extensió',
  'Install an extension from a git repo or local path':
    "Instal·la una extensió des d'un dipòsit de Git o un camí local",
  'Uninstall an extension': 'Desinstal·la una extensió',
  'No extensions installed.': 'No hi ha extensions instal·lades.',
  'Extension "{{name}}" not found.': 'Extensió "{{name}}" no trobada.',
  'No extensions to update.': 'No hi ha extensions per actualitzar.',
  'Usage: /extensions install <source>': 'Ús: /extensions install <font>',
  'Installing extension from "{{source}}"...':
    'Instal·lant extensió des de "{{source}}"...',
  'Extension "{{name}}" installed successfully.':
    'L\'extensió "{{name}}" s\'ha instal·lat correctament.',
  'Failed to install extension from "{{source}}": {{error}}':
    'Error en instal·lar l\'extensió des de "{{source}}": {{error}}',
  'Do you want to continue? [Y/n]: ': 'Voleu continuar? [S/n]: ',
  'Do you want to continue?': 'Voleu continuar?',
  'Installing extension "{{name}}".': 'Instal·lant l\'extensió "{{name}}".',
  '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**':
    "**Les extensions poden introduir comportaments inesperats. Assegureu-vos d'haver investigat la font de l'extensió i de confiar en l'autor.**",
  'This extension will run the following MCP servers:':
    'Aquesta extensió executarà els següents MCP servers:',
  local: 'local',
  remote: 'remot',
  'This extension will add the following commands: {{commands}}.':
    'Aquesta extensió afegirà les ordres següents: {{commands}}.',
  'This extension will append info to your QWEN.md context using {{fileName}}':
    'Aquesta extensió afegirà informació al vostre context QWEN.md usant {{fileName}}',
  'This extension will install the following skills:':
    'Aquesta extensió instal·larà les habilitats següents:',
  'This extension will install the following subagents:':
    'Aquesta extensió instal·larà els subagents següents:',
  'This extension will install the following workflows (JavaScript scripts that can start subagents):':
    'Aquesta extensió instal·larà els fluxos de treball següents (scripts JavaScript que poden iniciar subagents):',
  'These workflow scripts changed since the installed version: {{names}}.':
    'Aquests scripts de flux de treball han canviat des de la versió instal·lada: {{names}}.',
  'Installation cancelled for "{{name}}".':
    'Instal·lació cancel·lada per a "{{name}}".',
  'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.':
    'Esteu instal·lant una extensió des de {{originSource}}. Algunes funcions poden no funcionar perfectament amb Qwen Code.',
  '--ref and --auto-update are not applicable for marketplace extensions.':
    "--ref i --auto-update no s'apliquen a les extensions del mercat.",
  'Extension "{{name}}" installed successfully and enabled.':
    'L\'extensió "{{name}}" s\'ha instal·lat i activat correctament.',
  'The github URL, local path, or marketplace source (marketplace-url:plugin-name) of the extension to install.':
    "La URL de GitHub, el camí local o la font del mercat (marketplace-url:nom-del-connector) de l'extensió a instal·lar.",
  'The git ref to install from.':
    'La referència git des de la qual instal·lar.',
  'Enable auto-update for this extension.':
    "Activar l'actualització automàtica per a aquesta extensió.",
  'Enable pre-release versions for this extension.':
    'Activar les versions preliminars per a aquesta extensió.',
  'Acknowledge the security risks of installing an extension and skip the confirmation prompt.':
    "Acceptar els riscos de seguretat d'instal·lar una extensió i ometre el missatge de confirmació.",
  'The source argument must be provided.': "Cal proporcionar l'argument font.",
  'Extension "{{name}}" successfully uninstalled.':
    'L\'extensió "{{name}}" s\'ha desinstal·lat correctament.',
  'Uninstalls an extension.': 'Desinstal·la una extensió.',
  'The name or source path of the extension to uninstall.':
    "El nom o camí font de l'extensió a desinstal·lar.",
  'Please include the name of the extension to uninstall as a positional argument.':
    "Incloeu el nom de l'extensió a desinstal·lar com a argument posicional.",
  'Enables an extension.': 'Activa una extensió.',
  'The name of the extension to enable.': "El nom de l'extensió a activar.",
  'The scope to enable the extension in. If not set, will be enabled in all scopes.':
    "L'àmbit en el qual activar l'extensió. Si no s'estableix, s'activarà en tots els àmbits.",
  'Extension "{{name}}" successfully enabled for scope "{{scope}}".':
    'L\'extensió "{{name}}" s\'ha activat correctament per a l\'àmbit "{{scope}}".',
  'Extension "{{name}}" successfully enabled in all scopes.':
    'L\'extensió "{{name}}" s\'ha activat correctament en tots els àmbits.',
  'Invalid scope: {{scope}}. Please use one of {{scopes}}.':
    'Àmbit no vàlid: {{scope}}. Useu un dels següents: {{scopes}}.',
  'Disables an extension.': 'Desactiva una extensió.',
  'The name of the extension to disable.': "El nom de l'extensió a desactivar.",
  'The scope to disable the extension in.':
    "L'àmbit en el qual desactivar l'extensió.",
  'Extension "{{name}}" successfully disabled for scope "{{scope}}".':
    'L\'extensió "{{name}}" s\'ha desactivat correctament per a l\'àmbit "{{scope}}".',
  'Extension "{{name}}" successfully updated: {{oldVersion}} → {{newVersion}}.':
    'L\'extensió "{{name}}" s\'ha actualitzat correctament: {{oldVersion}} → {{newVersion}}.',
  'Unable to install extension "{{name}}" due to missing install metadata':
    'No es pot instal·lar l\'extensió "{{name}}" per manca de metadades d\'instal·lació',
  'Extension "{{name}}" is already up to date.':
    'L\'extensió "{{name}}" ja és al dia.',
  'Updates all extensions or a named extension to the latest version.':
    "Actualitza totes les extensions o una extensió específica a l'última versió.",
  'Update all extensions.': 'Actualitza totes les extensions.',
  'The name of the extension to update.': "El nom de l'extensió a actualitzar.",
  'Either an extension name or --all must be provided':
    "Cal proporcionar un nom d'extensió o --all",
  'Lists installed extensions.': 'Llista les extensions instal·lades.',
  'Path:': 'Camí:',
  'Source:': 'Font:',
  'Type:': 'Tipus:',
  'Release tag:': 'Etiqueta de versió:',
  'Enabled (User):': 'Activada (Usuari):',
  'Enabled (Workspace):': 'Activada (Espai de treball):',
  'Workspaces:': 'Espais de treball:',
  'Include versioned extensions bound only to other workspaces.':
    'Inclou les extensions versionades vinculades només a altres espais de treball.',
  'No extensions active in this workspace. Use --all to see all installed versions.':
    'No hi ha extensions actives en aquest espai de treball. Utilitza --all per veure totes les versions instal·lades.',
  'Removes unreferenced versioned extensions.':
    'Elimina les extensions versionades sense referències.',
  'Checks the Mod in a local extension and lists what runs in Qwen Code.':
    "Comprova el Mod d'una extensió local i mostra què funciona a Qwen Code.",
  'The directory of the extension.': "El directori de l'extensió.",
  'Show what would be pruned without modifying disk or store state.':
    "Mostra què s'eliminaria sense modificar el disc ni l'estat del magatzem.",
  'Drop version bindings whose workspace directory no longer exists on disk before pruning.':
    "Elimina abans de netejar els vincles de versió el directori d'espai de treball dels quals ja no existeix al disc.",
  'No unused extension versions to prune.':
    "No hi ha versions d'extensions sense ús per netejar.",
  'Would prune {{count}} stale workspace reference(s).':
    "S'eliminarien {{count}} referència(es) d'espai de treball obsoleta(es).",
  'Pruned {{count}} stale workspace reference(s).':
    "S'han eliminat {{count}} referència(es) d'espai de treball obsoleta(es).",
  'Would prune {{name}} ({{slot}}) at {{directory}}':
    "S'eliminaria {{name}} ({{slot}}) a {{directory}}",
  'Pruned {{name}} ({{slot}}) at {{directory}}':
    "S'ha eliminat {{name}} ({{slot}}) a {{directory}}",
  'Version slot shown by extensions list --all, or "primary" for the global install.':
    'Ranura de versió mostrada per extensions list --all, o "primary" per a la instal·lació global.',
  'Extension "{{name}}" matching slot "{{slot}}" not found.':
    'No s\'ha trobat l\'extensió "{{name}}" que coincideixi amb la ranura "{{slot}}".',
  'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.':
    'Diverses extensions coincideixen amb "{{name}}" i la ranura "{{slot}}". Utilitza el nom de l\'extensió.',
  'Install a new version of "{{name}}" with --scope workspace to switch this workspace to it.':
    'Instal·la una nova versió de "{{name}}" amb --scope workspace per canviar-hi aquest espai de treball.',
  'Context files:': 'Fitxers de context:',
  'Skills:': 'Habilitats:',
  'Agents:': 'Agents:',
  'Workflows:': 'Fluxos de treball:',
  'MCP servers:': 'MCP servers:',
  'Link extension failed to install.':
    "No s'ha pogut instal·lar l'extensió d'enllaç.",
  'Extension "{{name}}" linked successfully and enabled.':
    'L\'extensió "{{name}}" s\'ha enllaçat i activat correctament.',
  'Links an extension from a local path. Updates made to the local path will always be reflected.':
    "Enllaça una extensió des d'un camí local. Els canvis al camí local sempre es reflectiran.",
  'The name of the extension to link.': "El nom de l'extensió a enllaçar.",
  'Set a specific setting for an extension.':
    'Establir una configuració específica per a una extensió.',
  'Name of the extension to configure.': "Nom de l'extensió a configurar.",
  'The setting to configure (name or env var).':
    "La configuració a establir (nom o variable d'entorn).",
  'The scope to set the setting in.': "L'àmbit on establir la configuració.",
  'List all settings for an extension.':
    "Llistar tota la configuració d'una extensió.",
  'Name of the extension.': "Nom de l'extensió.",
  'Extension "{{name}}" has no settings to configure.':
    'L\'extensió "{{name}}" no té cap configuració.',
  'Settings for "{{name}}":': 'Configuració per a "{{name}}":',
  '(workspace)': '(espai de treball)',
  '(workspace default)': '(per defecte de l’espai de treball)',
  '(user)': '(usuari)',
  '[not set]': '[no establert]',
  '[value stored in keychain]': '[valor emmagatzemat al clauer]',
  'Value:': 'Valor:',
  'Manage extension settings.': 'Gestiona la configuració de les extensions.',
  'You need to specify a command (set or list).':
    'Cal especificar una ordre (set o list).',

  // ============================================================================
  // Selecció de connector / Mercat
  // ============================================================================
  'No plugins available in this marketplace.':
    'No hi ha connectors disponibles en aquest mercat.',
  'Select a plugin to install from marketplace "{{name}}":':
    'Seleccioneu un connector per instal·lar des del mercat "{{name}}":',
  'Plugin selection cancelled.': 'Selecció de connector cancel·lada.',
  'Select a plugin from "{{name}}"': 'Selecciona un connector de "{{name}}"',
  'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel':
    'Useu ↑↓ o j/k per navegar, Return per seleccionar, Escape per cancel·lar',
  '{{count}} more above': '{{count}} més amunt',
  '{{count}} more below': '{{count}} més avall',
  'manage IDE integration': "gestiona la integració de l'IDE",
  'check status of IDE integration':
    "comprova l'estat de la integració de l'IDE",
  'install required IDE companion for {{ideName}}':
    "instal·la el complement d'IDE necessari per a {{ideName}}",
  'enable IDE integration': "activa la integració de l'IDE",
  'disable IDE integration': "desactiva la integració de l'IDE",
  'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.':
    "La integració de l'IDE no és compatible en el vostre entorn actual. Per usar aquesta funció, executeu Qwen Code en un dels IDEs compatibles: VS Code o bifurcacions de VS Code.",
  'Set up GitHub Actions': 'Configura GitHub Actions',
  'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)':
    'Configura les dreceres del terminal per a entrada multilínia (VS Code, Cursor, Windsurf, Trae)',
  'Please restart your terminal for the changes to take effect.':
    'Reinicieu el terminal perquè els canvis tinguin efecte.',
  'Failed to configure terminal: {{error}}':
    'Error en configurar el terminal: {{error}}',
  'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.':
    "No s'ha pogut determinar el camí de configuració de {{terminalName}} a Windows: la variable d'entorn APPDATA no està establerta.",
  '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.':
    '{{terminalName}} keybindings.json existeix però no és un array JSON vàlid. Corregiu el fitxer manualment o elimineu-lo per permetre la configuració automàtica.',
  'File: {{file}}': 'Fitxer: {{file}}',
  'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.':
    'Error en analitzar {{terminalName}} keybindings.json. El fitxer conté JSON no vàlid. Corregiu el fitxer manualment o elimineu-lo per permetre la configuració automàtica.',
  'Error: {{error}}': 'Error: {{error}}',
  'Shift+Enter binding already exists': 'La drecera Shift+Enter ja existeix',
  'Ctrl+Enter binding already exists': 'La drecera Ctrl+Enter ja existeix',
  'Existing keybindings detected. Will not modify to avoid conflicts.':
    "S'han detectat dreceres existents. No es modificaran per evitar conflictes.",
  'Please check and modify manually if needed: {{file}}':
    'Comproveu i modifiqueu manualment si cal: {{file}}',
  'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.':
    "S'han afegit les dreceres Shift+Return i Ctrl+Return a {{terminalName}}.",
  'Modified: {{file}}': 'Modificat: {{file}}',
  '{{terminalName}} keybindings already configured.':
    'Les dreceres de {{terminalName}} ja estan configurades.',
  'Failed to configure {{terminalName}}.':
    'Error en configurar {{terminalName}}.',
  'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).':
    'El vostre terminal ja està configurat per a una experiència òptima amb entrada multilínia (Shift+Return i Ctrl+Return).',

  // ============================================================================
  // Ordres - Hooks
  // ============================================================================
  'Manage Qwen Code hooks': 'Gestiona els hooks de Qwen Code',
  'List all configured hooks': 'Llista tots els hooks configurats',
  Hooks: 'Hooks',
  'A hook stopped the turn: {{reason}}':
    'Un hook ha aturat el torn: {{reason}}',
  'Loading hooks...': 'Carregant hooks...',
  'Error loading hooks:': 'Error en carregar els hooks:',
  'Press Escape to close': 'Premeu Escape per tancar',
  'Press Escape, Ctrl+C, or Ctrl+D to cancel':
    'Premeu Escape, Ctrl+C o Ctrl+D per cancel·lar',
  'Press Space, Enter, or Escape to dismiss':
    'Premeu Space, Return o Escape per descartar',
  'No hook selected': 'Cap hook seleccionat',
  'No hook events found.': "No s'han trobat esdeveniments de hook.",
  '{{count}} hook configured': '{{count}} hook configurat',
  '{{count}} hooks configured': '{{count}} hooks configurats',
  'Reopen this menu to reload hook definitions.':
    'Torneu a obrir aquest menú per recarregar les definicions dels hooks.',
  'Hook controls and HTTP security settings require a restart.':
    'Els controls dels hooks i la configuració de seguretat HTTP requereixen un reinici.',
  'Failed to reload hook definitions: {{error}}':
    'No s’han pogut recarregar les definicions dels hooks: {{error}}',
  'Enter to select · Esc to cancel':
    'Return per seleccionar · Esc per cancel·lar',
  'Exit codes:': 'Codis de sortida:',
  'Configured hooks:': 'Hooks configurats:',
  'No hooks configured for this event.':
    'No hi ha hooks configurats per a aquest esdeveniment.',
  'To add hooks, edit settings.json directly or ask Qwen.':
    'Per afegir hooks, editeu settings.json directament o demaneu-ho a Qwen.',
  'Enter to select · Esc to go back':
    'Return per seleccionar · Esc per tornar enrere',
  'Hook details': 'Detalls del hook',
  'Event:': 'Esdeveniment:',
  'Extension:': 'Extensió:',
  'No hook config selected': 'Cap configuració de hook seleccionada',
  'To modify or remove this hook, edit settings.json directly or ask Qwen to help.':
    'Per modificar o eliminar aquest hook, editeu settings.json directament o demaneu ajuda a Qwen.',
  'Hook Configuration - Disabled': 'Configuració de hooks - Desactivats',
  'All hooks are currently disabled. You have {{count}} that are not running.':
    'Tots els hooks estan desactivats. En teniu {{count}} que no estan en execució.',
  '{{count}} configured hook': '{{count}} hook configurat',
  '{{count}} configured hooks': '{{count}} hooks configurats',
  'When hooks are disabled:': 'Quan els hooks estan desactivats:',
  'No hook commands will execute': "Cap ordre de hook s'executarà",
  'StatusLine will not be displayed': "La barra d'estat no es mostrarà",
  'Tool operations will proceed without hook validation':
    "Les operacions d'eines continuaran sense validació de hook",
  'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.':
    'Per tornar a activar els hooks, elimineu "disableAllHooks" de settings.json o demaneu-ho a Qwen Code.',
  Project: 'Projecte',
  User: 'Usuari',
  Skill: 'Habilitat',
  System: 'Sistema',
  Extension: 'Extensió',
  'Local Settings': 'Configuració local',
  'User Settings': "Configuració d'usuari",
  'System Settings': 'Configuració del sistema',
  Extensions: 'Extensions',
  'Session (temporary)': 'Sessió (temporal)',
  'Before tool execution': "Abans de l'execució de l'eina",
  'After tool execution': "Després de l'execució de l'eina",
  'After tool execution fails': "Quan falla l'execució de l'eina",
  'When notifications are sent': "Quan s'envien notificacions",
  'When the user submits a prompt': "Quan l'usuari envia un missatge",
  'When a slash command expands into a prompt':
    "Quan una ordre de barra s'expandeix en un missatge",
  'When a new session is started': "Quan s'inicia una nova sessió",
  'Right before Qwen Code concludes its response':
    'Immediatament abans que Qwen Code conclou la seva resposta',
  'When a subagent (Agent tool call) is started':
    "Quan s'inicia un subagent (crida a l'eina Agent)",
  'Right before a subagent concludes its response':
    'Immediatament abans que un subagent conclou la seva resposta',
  'Before conversation compaction': 'Abans de la compactació de la conversa',
  'When a session is ending': "Quan una sessió s'està acabant",
  'When a permission dialog is displayed':
    'Quan es mostra un diàleg de permisos',
  'Input to command is JSON of tool call arguments.':
    "L'entrada a l'ordre és JSON dels arguments de la crida a l'eina.",
  'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).':
    'L\'entrada a l\'ordre és JSON amb els camps "inputs" (arguments de la crida a l\'eina) i "response" (resposta de la crida a l\'eina).',
  'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.':
    "L'entrada a l'ordre és JSON amb tool_name, tool_input, tool_use_id, error, error_type, is_interrupt i is_timeout.",
  'Input to command is JSON with notification message and type.':
    "L'entrada a l'ordre és JSON amb el missatge de notificació i el tipus.",
  'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).':
    'L’entrada de l’ordre és JSON amb "prompt" (el prompt actual vinculat al model) i el camp opcional "submitted_prompt" (la projecció de text capturada en un límit d’enviament compatible).',
  'Input to command is JSON with command_name, command_args, and expanded prompt text.':
    "L'entrada a l'ordre és JSON amb command_name, command_args i el text del missatge expandit.",
  'Input to command is JSON with session start source.':
    "L'entrada a l'ordre és JSON amb la font d'inici de sessió.",
  'Input to command is JSON with session end reason.':
    "L'entrada a l'ordre és JSON amb el motiu de fi de sessió.",
  'Input to command is JSON with agent_id and agent_type.':
    "L'entrada a l'ordre és JSON amb agent_id i agent_type.",
  'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.':
    "L'entrada a l'ordre és JSON amb agent_id, agent_type i agent_transcript_path.",
  'Input to command is JSON with compaction details.':
    "L'entrada a l'ordre és JSON amb els detalls de compactació.",
  'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.':
    "L'entrada a l'ordre és JSON amb tool_name, tool_input i tool_use_id. La sortida JSON amb hookSpecificOutput conté la decisió de permetre o denegar.",
  'stdout/stderr not shown': 'stdout/stderr no es mostra',
  'show stderr to model and continue conversation':
    "mostra l'stderr al model i continua la conversa",
  'show stderr to user only': "mostra l'stderr només a l'usuari",
  'stdout shown in transcript mode (ctrl+o)':
    'stdout mostrat en mode transcripció (ctrl+o)',
  'show stderr to model immediately': "mostra l'stderr al model immediatament",
  'show stderr to user only but continue with tool call':
    "mostra l'stderr només a l'usuari, però continua amb la crida a l'eina",
  'block processing, erase original prompt, and show stderr to user only':
    "bloca el processament, esborra el missatge original i mostra l'stderr només a l'usuari",
  'block expanded prompt submission and show stderr to user only':
    "bloca l'enviament del missatge expandit i mostra l'stderr només a l'usuari",
  'stdout shown to Qwen': 'stdout mostrat a Qwen',
  'show stderr to user only (blocking errors ignored)':
    "mostra l'stderr només a l'usuari (s'ignoren els errors de blocatge)",
  'command completes successfully': "l'ordre es completa correctament",
  'stdout shown to subagent': 'stdout mostrat al subagent',
  'show stderr to subagent and continue having it run':
    "mostra l'stderr al subagent i en continua l'execució",
  'stdout appended as custom compact instructions':
    'stdout afegit com a instruccions compactes personalitzades',
  'block compaction': 'bloca la compactació',
  'show stderr to user only but continue with compaction':
    "mostra l'stderr només a l'usuari, però continua amb la compactació",
  'use hook decision if provided': 'usar la decisió del hook si es proporciona',
  'Config not loaded.': 'Configuració no carregada.',
  'Hooks are not enabled. Enable hooks in settings to use this feature.':
    'Els hooks no estan activats. Activeu els hooks a la configuració per usar aquesta funció.',
  // ============================================================================
  // Ordres - Exportació de sessió
  // ============================================================================
  'Export current session message history to a file':
    "Exportar l'historial de missatges de la sessió actual a un fitxer",
  'Export session to HTML format': 'Exportar la sessió en format HTML',
  'Export session to JSON format': 'Exportar la sessió en format JSON',
  'Export session to JSONL format (one message per line)':
    'Exportar la sessió en format JSONL (un missatge per línia)',
  'Export session to markdown format': 'Exportar la sessió en format markdown',

  // ============================================================================
  // Ordres - Idees
  // ============================================================================
  'generate personalized programming insights from your chat history':
    'generar idees de programació personalitzades a partir del vostre historial de xat',

  // ============================================================================
  // Ordres - Historial de sessió
  // ============================================================================
  'Resume a previous session': 'Reprendre una sessió anterior',
  'Fork the current conversation into a new session':
    'Bifurca la conversa actual en una sessió nova',
  'Spawn a background agent that inherits the full conversation':
    'Inicia un agent en segon pla que hereta tota la conversa',
  'Please provide a directive. Usage: /fork <directive>':
    'Proporcioneu una directiva. Ús: /fork <directiva>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    "No es pot crear una bifurcació mentre hi ha una resposta o una crida a una eina en curs. Espereu que acabi o resolgueu la crida a l'eina pendent.",
  'Cannot fork before the first conversation turn.':
    'No es pot crear una bifurcació abans del primer torn de conversa.',
  'The agent tool is unavailable; cannot fork.':
    "L'eina d'agent no està disponible; no es pot crear una bifurcació.",
  'Failed to launch fork: {{error}}':
    'No s’ha pogut iniciar la bifurcació: {{error}}',
  'User launched a background fork via /fork: {{directive}}':
    "L'usuari ha iniciat una bifurcació en segon pla amb /fork: {{directive}}",
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.':
    "S'ha bifurcat a un agent en segon pla. Hereta aquesta conversa i s'executa sense bloquejar — feu-ne el seguiment al tauler de tasques en segon pla; informarà quan acabi.",
  'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    "No es pot bifurcar mentre hi ha una resposta o una crida a una eina en curs. Espereu que acabi o resolgueu la crida a l'eina pendent.",
  'No conversation to branch.': 'No hi ha cap conversa per bifurcar.',
  'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested':
    "Restaurar una crida a una eina. Això restablirà la conversa i l'historial de fitxers a l'estat en què es trobaven quan es va suggerir la crida a l'eina",
  'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.':
    "No s'ha pogut detectar el tipus de terminal. Terminals compatibles: VS Code, Cursor, Windsurf i Trae.",
  'Terminal "{{terminal}}" is not supported yet.':
    'El terminal "{{terminal}}" no és compatible encara.',

  // ============================================================================
  // Ordres - Idioma
  // ============================================================================
  'Invalid language. Available: {{options}}':
    'Idioma no vàlid. Disponibles: {{options}}',
  'Language subcommands do not accept additional arguments.':
    "Les subordres d'idioma no accepten arguments addicionals.",
  'Current UI language: {{lang}}': 'Idioma actual de la interfície: {{lang}}',
  'Current LLM output language: {{lang}}':
    'Idioma actual de la sortida del model: {{lang}}',
  'Set UI language': "Establir l'idioma de la interfície",
  'Set LLM output language': "Establir l'idioma de sortida del model",
  'Usage: /language ui [{{options}}]': 'Ús: /language ui [{{options}}]',
  'Usage: /language output <language>': 'Ús: /language output <idioma>',
  'Example: /language output 中文': 'Exemple: /language output 中文',
  'Example: /language output English': 'Exemple: /language output English',
  'Example: /language output 日本語': 'Exemple: /language output 日本語',
  'UI language changed to {{lang}}':
    'Idioma de la interfície canviat a {{lang}}',
  'LLM output language set to {{lang}}':
    'Idioma de sortida del model establert a {{lang}}',
  'Please restart the application for the changes to take effect.':
    "Reinicieu l'aplicació perquè els canvis tinguin efecte.",
  'Failed to generate LLM output language rule file: {{error}}':
    "Error en generar el fitxer de regles d'idioma de sortida del model: {{error}}",
  'Invalid command. Available subcommands:':
    'Ordre no vàlida. Subordres disponibles:',
  'Available subcommands:': 'Subordres disponibles:',
  'To request additional UI language packs, please open an issue on GitHub.':
    "Per sol·licitar paquets d'idioma addicionals per a la interfície, obriu una incidència a GitHub.",
  'Available options:': 'Opcions disponibles:',
  'Set UI language to {{name}}':
    "Establir l'idioma de la interfície a {{name}}",

  // ============================================================================
  // Ordres - Mode d'aprovació
  // ============================================================================
  'Tool Approval Mode': "Mode d'aprovació d'eines",
  'Analyze only, do not modify files or execute commands':
    'Analitzar només, sense modificar fitxers ni executar ordres',
  'Require approval for file edits or shell commands':
    'Requerir aprovació per a edicions de fitxers o ordres shell',
  'Automatically approve file edits':
    'Aprovar automàticament les edicions de fitxers',
  'Use classifier to automatically approve safe tool calls':
    'Utilitzar el classificador per aprovar automàticament les crides segures a eines',
  'Automatically approve all tools': 'Aprovar automàticament totes les eines',
  'Workspace approval mode exists and takes priority. User-level change will have no effect.':
    "Existeix un mode d'aprovació de l'espai de treball i té prioritat. El canvi a nivell d'usuari no tindrà cap efecte.",
  'Apply To': 'Aplicar a',
  'Workspace Settings': "Configuració de l'espai de treball",
  'Open auto-memory folder': 'Obre la carpeta de memòria automàtica',
  'Auto-memory: {{status}}': 'Memòria automàtica: {{status}}',
  'Auto-dream: {{status}} · {{lastDream}} · /dream to run':
    'Auto-dream: {{status}} · {{lastDream}} · /dream per executar',
  'Auto-skill: {{status}}': 'Habilitat automàtica: {{status}}',
  never: 'mai',
  on: 'activada',
  off: 'desactivada',
  'Remove matching entries from managed auto-memory.':
    'Suprimeix les entrades coincidents de la memòria automàtica gestionada.',
  'Usage: /forget <memory text to remove>':
    'Ús: /forget <text de memòria a eliminar>',
  'No managed auto-memory entries matched: {{query}}':
    'Cap entrada de memòria automàtica gestionada coincideix: {{query}}',
  'Bind a GitHub pull request to this session':
    'Vincula una pull request de GitHub a aquesta sessió',
  'Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Ús: /pr [número | url | ~número | unbind <número | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'No PRs bound to this session.': 'Cap PR vinculat a aquesta sessió.',
  'Bound PRs: {{list}}': 'PR vinculats: {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Referència de PR no vàlida. Ús: /pr [número | url | ~número | unbind <número | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.':
    'No s’ha pogut resoldre el PR #{{number}} mitjançant gh. Indiqueu l’URL complet del PR.',
  'Bound PR #{{number}} to this session: {{url}}':
    'PR #{{number}} vinculat a aquesta sessió: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}':
    'El PR #{{number}} ja està vinculat a aquesta sessió: {{url}}',
  'Failed to bind PR #{{number}}.': 'No s’ha pogut vincular el PR #{{number}}.',
  'Failed to bind PR #{{number}}: {{message}}':
    'No s’ha pogut vincular el PR #{{number}}: {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}':
    'PR #{{number}} desvinculat d’aquesta sessió: {{url}}',
  'PR #{{number}} is not bound to this session.':
    'El PR #{{number}} no està vinculat a aquesta sessió.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}':
    'El PR #{{number}} està vinculat a un URL diferent en aquesta sessió: {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}':
    'No s’ha pogut desvincular el PR #{{number}}: {{message}}',
  'Could not read the PR bindings for this session.':
    'No s’han pogut llegir els vincles de PR d’aquesta sessió.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.':
    'GitHub CLI (gh) no està disponible o ha excedit el temps d’espera. Indiqueu l’URL complet del PR per vincular sense ell.',
  'Consolidate managed auto-memory topic files.':
    'Consolida els fitxers de temes de memòria automàtica gestionada.',
  'Open MCP management dialog': 'Obre el diàleg de gestió MCP',
  'Could not retrieve tool registry.':
    "No s'ha pogut recuperar el registre d'eines.",
  "Successfully authenticated and refreshed tools for '{{name}}'.":
    "S'ha autenticat correctament i s'han actualitzat les eines per a '{{name}}'.",
  "Re-discovering tools from '{{name}}'...":
    "Redescobrint les eines de '{{name}}'...",
  "Discovered {{count}} tool(s) from '{{name}}'.":
    "S'han descobert {{count}} eina(es) de '{{name}}'.",
  'Authentication complete. Returning to server details...':
    'Autenticació completada. Tornant als detalls del servidor...',
  'Authentication successful.': 'Autenticació correcta.',
  // ============================================================================
  // Diàleg de gestió MCP
  // ============================================================================
  'Manage MCP servers': 'Gestiona els MCP servers',
  'Server Detail': 'Detalls del servidor',
  Tools: 'Eines',
  'Tool Detail': "Detalls de l'eina",
  'Loading...': 'Carregant...',
  'Unknown step': 'Pas desconegut',
  'Esc to back': 'Esc per tornar',
  '↑↓ to navigate · Enter to select · Esc to close':
    '↑↓ per navegar · Return per seleccionar · Esc per tancar',
  '↑↓ to navigate · Enter to select · Esc to back':
    '↑↓ per navegar · Return per seleccionar · Esc per tornar',
  '↑↓ to navigate · Enter to confirm · Esc to back':
    '↑↓ per navegar · Return per confirmar · Esc per tornar',
  'User Settings (global)': "Configuració d'usuari (global)",
  'Workspace Settings (project-specific)':
    "Configuració de l'espai de treball (específica del projecte)",
  'Disable server:': 'Desactiva el servidor:',
  'Select where to add the server to the exclude list:':
    "Seleccioneu on afegir el servidor a la llista d'exclusió:",
  'Press Enter to confirm, Esc to cancel':
    'Premeu Return per confirmar, Esc per cancel·lar',
  'View tools': 'Visualitza les eines',
  Reconnect: 'Reconnecta',
  Enable: 'Activa',
  Disable: 'Desactiva',
  Authenticate: 'Autentica',
  'Re-authenticate': 'Torna a autenticar',
  'Clear Authentication': "Esborra l'autenticació",
  'Server:': 'Servidor:',
  'Command:': 'Ordre:',
  'Working Directory:': 'Directori de treball:',
  'No server selected': 'Cap servidor seleccionat',
  prompts: 'missatges',
  'Error:': 'Error:',
  tool: 'eina',
  tools: 'eines',
  connected: 'connectat',
  connecting: 'connectant',
  disconnected: 'desconnectat',
  'User MCPs': "MCPs de l'usuari",
  'Project MCPs': 'MCPs del projecte',
  'Extension MCPs': 'MCPs de les extensions',
  server: 'servidor',
  servers: 'servidors',
  'Add MCP servers to your settings to get started.':
    'Afegiu MCP servers a la configuració per començar.',
  'Run qwen --debug to see error logs':
    "Executeu qwen --debug per veure els registres d'errors",
  'OAuth Authentication': 'Autenticació OAuth',
  'Authenticating... Please complete the login in your browser.':
    "Autenticant... Completeu l'inici de sessió al vostre navegador.",
  'Press c to copy the authorization URL to your clipboard.':
    "Premeu c per copiar la URL d'autorització al porta-retalls.",
  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.':
    'Sol·licitud de còpia enviada al vostre terminal. Si el que enganxeu és buit, copieu la URL anterior manualment.',
  'Cannot write to terminal — copy the URL above manually.':
    'No es pot escriure al terminal — copieu la URL anterior manualment.',
  'No tools available for this server.':
    'No hi ha eines disponibles per a aquest servidor.',
  destructive: 'destructiu',
  'read-only': 'només lectura',
  'open-world': 'món obert',
  idempotent: 'idempotent',
  'Tools for {{serverName}}': 'Eines per a {{serverName}}',
  '{{current}}/{{total}}': '{{current}}/{{total}}',
  required: 'obligatori',
  Parameters: 'Paràmetres',
  'No tool selected': 'Cap eina seleccionada',
  Server: 'Servidor',
  '{{count}} invalid tools': '{{count}} eines no vàlides',
  invalid: 'no vàlid',
  'invalid: {{reason}}': 'no vàlid: {{reason}}',
  'missing name': 'nom absent',
  'missing description': 'descripció absent',
  '(unnamed)': '(sense nom)',
  'Warning: This tool cannot be called by the LLM':
    'Advertència: el model no pot cridar aquesta eina',
  Reason: 'Motiu',
  'Tools must have both name and description to be used by the LLM.':
    'Les eines han de tenir nom i descripció per poder ser usades pel model.',
  // ===========================================================
  // Ordres - Resum
  // ============================================================================
  'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md':
    'Generar un resum del projecte i desar-lo a .qwen/PROJECT_SUMMARY.md',
  'No chat client available to generate summary.':
    'No hi ha cap client de xat disponible per generar el resum.',
  'Already generating summary, wait for previous request to complete':
    "Ja s'està generant el resum, espereu que acabi la sol·licitud anterior",
  'No conversation found to summarize.':
    "No s'ha trobat cap conversa per resumir.",
  'Summary path already exists and is not a generated summary: {{path}}':
    'El camí del resum ja existeix i no és un resum generat: {{path}}',
  'Summary path must be within the project root.':
    'El camí del resum ha de ser dins de la arrel del projecte.',
  'Summary path resolves to an existing directory: {{path}}':
    'El camí del resum es resol a un directori existent: {{path}}',
  'Summary path ends with a separator but is an existing file: {{path}}':
    'El camí del resum acaba amb un separador però és un fitxer existent: {{path}}',
  'Failed to generate project context summary: {{error}}':
    'Error en generar el resum del context del projecte: {{error}}',
  'Saved project summary to {{filePathForDisplay}}.':
    'Resum del projecte desat a {{filePathForDisplay}}.',
  'Saving project summary...': 'Desant el resum del projecte...',
  'Generating project summary...': 'Generant el resum del projecte...',
  'Processing summary...': 'Processant el resum...',
  'Project summary generated and saved successfully!':
    "El resum del projecte s'ha generat i desat correctament!",
  'Saved to: {{filePath}}': 'Desat a: {{filePath}}',
  'Failed to generate summary - no text content received from LLM response':
    "Error en generar el resum - no s'ha rebut contingut de text de la resposta del model",

  // ============================================================================
  // Ordres - Model
  // ============================================================================
  'Switch the model for this session (--fast for suggestion model, [model-id] to switch immediately).':
    'Canviar el model per a aquesta sessió (--fast per al model de suggeriments)',
  'Set a lighter model for prompt suggestions and speculative execution':
    'Establir un model més lleuger per a suggeriments de missatges i execució especulativa',
  'Content generator configuration not available.':
    'Configuració del generador de contingut no disponible.',
  'Authentication type not available.': "Tipus d'autenticació no disponible.",
  'No models available for the current authentication type ({{authType}}).':
    "No hi ha models disponibles per al tipus d'autenticació actual ({{authType}}).",
  // Needs translation
  ' (not in model registry)': ' (not in model registry)',

  // ============================================================================
  // Ordres - Netejar
  // ============================================================================
  'Starting a new session, resetting chat, and clearing terminal.':
    'Iniciant una nova sessió, restablint el xat i netejant el terminal.',
  'Starting a new session and clearing.':
    'Iniciant una nova sessió i netejant.',

  // ============================================================================
  // Ordres - Comprimir
  // ============================================================================
  'Already compressing, wait for previous request to complete':
    "Ja s'està comprimint, espereu que acabi la sol·licitud anterior",
  'Failed to compress chat history.': "Error en comprimir l'historial del xat.",
  'Failed to compress chat history: {{error}}':
    "Error en comprimir l'historial del xat: {{error}}",
  'Compressing chat history': "Comprimint l'historial del xat",
  'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.':
    "L'historial del xat s'ha comprimit de {{originalTokens}} a {{newTokens}} tokens.",
  'Compression was not beneficial for this history size.':
    "La compressió no ha estat beneficiosa per a aquesta mida d'historial.",
  'Chat history compression did not reduce size. This may indicate issues with the compression prompt.':
    "La compressió de l'historial del xat no ha reduït la mida. Això pot indicar problemes amb el missatge de compressió.",
  'Could not compress chat history due to a token counting error.':
    "No s'ha pogut comprimir l'historial del xat per un error de recompte de tokens.",
  'Could not compress chat history because the compression summary was empty.':
    "No s'ha pogut comprimir l'historial del xat perquè el resum de compressió era buit.",
  'Could not compress chat history because the compression summary was truncated.':
    "No s'ha pogut comprimir l'historial del xat perquè el resum de compressió s'ha truncat.",
  'Could not compress chat history due to an API error.':
    "No s'ha pogut comprimir l'historial del xat per un error de l'API.",
  'Could not compress chat history due to an API error: {{detail}}.':
    "No s'ha pogut comprimir l'historial del xat per un error de l'API: {{detail}}.",
  'Could not compress chat history because it is too large for the context window.':
    "No s'ha pogut comprimir l'historial del xat perquè és massa gran per a la finestra de context.",
  // ============================================================================
  // Ordres - Directori
  // ============================================================================
  'Configuration is not available.': 'Configuració no disponible.',
  'Please provide at least one path to add.':
    'Proporcioneu almenys un camí per afegir.',
  'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.':
    "L'ordre /directory add no és compatible en perfils d'entorn aïllat restrictius. En el seu lloc, useu --include-directories en iniciar la sessió.",
  "Error adding '{{path}}': {{error}}": "Error en afegir '{{path}}': {{error}}",
  'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}':
    "S'han afegit correctament els fitxers QWEN.md dels directoris següents si n'hi ha:\n- {{directories}}",
  'Error refreshing memory: {{error}}':
    'Error en actualitzar la memòria: {{error}}',
  'Successfully added directories:\n- {{directories}}':
    "S'han afegit correctament els directoris:\n- {{directories}}",
  'Current workspace directories:\n{{directories}}':
    "Directoris actuals de l'espai de treball:\n{{directories}}",

  // ============================================================================
  // Ordres - Documentació
  // ============================================================================
  'Please open the following URL in your browser to view the documentation:\n{{url}}':
    'Obriu la URL següent al vostre navegador per veure la documentació:\n{{url}}',
  'Opening documentation in your browser: {{url}}':
    'Obrint la documentació al vostre navegador: {{url}}',

  // ============================================================================
  // Diàlegs - Confirmació d'eines
  // ============================================================================
  'Do you want to proceed?': 'Voleu continuar?',
  'Yes, allow once': 'Sí, permetre una vegada',
  'Allow always': 'Permetre sempre',
  Yes: 'Sí',
  No: 'No',
  'No (esc)': 'No (esc)',
  'Modify in progress:': 'Modificació en curs:',
  'Save and close external editor to continue':
    "Deseu i tanqueu l'editor extern per continuar",
  'Apply this change?': 'Aplicar aquest canvi?',
  'Yes, allow always': 'Sí, permetre sempre',
  'Modify with external editor': 'Modificar amb editor extern',
  'No, suggest changes (esc)': 'No, suggerir canvis (esc)',
  "Allow execution of: '{{command}}'?":
    "Permetre l'execució de: '{{command}}'?",
  'Always allow in this project': 'Permetre sempre en aquest projecte',
  'Always allow {{action}} in this project':
    'Permetre sempre {{action}} en aquest projecte',
  'Always allow for this user': 'Permetre sempre per a aquest usuari',
  'Always allow {{action}} for this user':
    'Permetre sempre {{action}} per a aquest usuari',
  'Yes, restore previous mode ({{mode}})':
    'Sí, restaurar el mode anterior ({{mode}})',
  'Yes, and auto-accept edits': 'Sí, i acceptar els canvis automàticament',
  'Yes, and manually approve edits': 'Sí, i aprovar els canvis manualment',
  'No, keep planning (esc)': 'No, seguir planificant (esc)',
  'URLs to fetch:': 'URLs a recuperar:',
  'MCP Server: {{server}}': 'MCP Server: {{server}}',
  'Tool: {{tool}}': 'Eina: {{tool}}',
  'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?':
    'Permetre l\'execució de MCP tool "{{tool}}" des de MCP server "{{server}}"?',
  // ============================================================================
  // Diàlegs - Confirmació de shell
  // ============================================================================
  'Shell Command Execution': "Execució d'ordres shell",
  'A custom command wants to run the following shell commands:':
    'Una ordre personalitzada vol executar les ordres shell següents:',
  // ============================================================================
  // Diàlegs - Benvinguda
  // ============================================================================
  'Current Plan:': 'Pla actual:',
  'Progress: {{done}}/{{total}} tasks completed':
    'Progrés: {{done}}/{{total}} tasques completades',
  ', {{inProgress}} in progress': ', {{inProgress}} en curs',
  'Pending Tasks:': 'Tasques pendents:',
  'What would you like to do?': 'Què voleu fer?',
  'Choose how to proceed with your session:':
    'Trieu com voleu continuar la vostra sessió:',
  'Start new chat session': 'Iniciar una nova sessió de xat',
  'Continue previous conversation': 'Continuar la conversa anterior',
  'Welcome back! (Last updated: {{timeAgo}})':
    'Benvingut de nou! (Darrera actualització: {{timeAgo}})',
  'Overall Goal:': 'Objectiu general:',
  'Connect a Provider': 'Connectar un proveïdor',
  'You must connect a provider to proceed. Press Ctrl+C again to exit.':
    'Cal connectar un proveïdor per continuar. Premeu Ctrl+C de nou per sortir.',
  'Terms of Services and Privacy Notice':
    'Termes de servei i avís de privacitat',
  'Qwen OAuth': 'Qwen OAuth',
  'Discontinued — switch to Coding Plan or API Key':
    'Descontinuat — canvieu a Coding Plan o API Key',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select Coding Plan or API Key instead.':
    'El nivell gratuït de Qwen OAuth es va descontinuar el 15-04-2026. Seleccioneu Coding Plan o API Key en el seu lloc.',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.':
    "El nivell gratuït de Qwen OAuth es va descontinuar el 15-04-2026. Seleccioneu un model d'un altre proveïdor o executeu /auth per canviar.",
  '\n⚠ Qwen OAuth free tier was discontinued on 2026-04-15. Please select another option.\n':
    '\n⚠ El nivell gratuït de Qwen OAuth es va descontinuar el 15-04-2026. Seleccioneu una altra opció.\n',
  'Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    "De pagament · Fins a 6.000 sol·licituds/5 h · Tots els models de Coding Plan d'Alibaba Cloud",
  'Alibaba Cloud Coding Plan': "Coding Plan d'Alibaba Cloud",
  'Bring your own API key': 'Porteu la vostra pròpia API Key',
  'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.':
    "L'autenticació ha de ser {{enforcedType}}, però actualment esteu usant {{currentType}}.",
  'Qwen OAuth Authentication': 'Autenticació Qwen OAuth',
  'Please visit this URL to authorize:': 'Visiteu aquesta URL per autoritzar:',
  'Waiting for authorization': "Esperant l'autorització",
  'Time remaining:': 'Temps restant:',
  'Qwen OAuth Authentication Timeout':
    "Temps d'espera de l'autenticació Qwen OAuth esgotat",
  'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.':
    "El token OAuth ha expirat (més de {{seconds}} segons). Seleccioneu el mètode d'autenticació de nou.",
  'Press any key to return to authentication type selection.':
    "Premeu qualsevol tecla per tornar a la selecció del tipus d'autenticació.",
  'Waiting for Qwen OAuth authentication...':
    "Esperant l'autenticació Qwen OAuth...",
  'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.':
    "Manca l'API Key per a l'autenticació compatible amb OpenAI. Establiu settings.security.auth.apiKey o la variable d'entorn {{envKeyHint}}.",
  '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.':
    "La variable d'entorn {{envKeyHint}} no s'ha trobat. Establiu-la al fitxer .env o a les variables d'entorn.",
  '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.':
    "La variable d'entorn {{envKeyHint}} no s'ha trobat (o establiu settings.security.auth.apiKey). Establiu-la al fitxer .env o a les variables d'entorn.",
  'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.':
    "Manca l'API Key per a l'autenticació compatible amb OpenAI. Establiu la variable d'entorn {{envKeyHint}}.",
  'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.':
    'El proveïdor Anthropic no té la baseUrl obligatòria a modelProviders[].baseUrl.',
  'ANTHROPIC_BASE_URL environment variable not found.':
    "La variable d'entorn ANTHROPIC_BASE_URL no s'ha trobat.",
  'Invalid auth method selected.':
    "S'ha seleccionat un mètode d'autenticació no vàlid.",
  'Failed to authenticate. Message: {{message}}':
    'Error en autenticar-se. Missatge: {{message}}',
  'Authenticated successfully with {{authType}} credentials.':
    "S'ha autenticat correctament amb les credencials {{authType}}.",
  'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}':
    'Valor de QWEN_DEFAULT_AUTH_TYPE no vàlid: "{{value}}". Els valors vàlids són: {{validValues}}',
  // ============================================================================
  // Diàlegs - Model
  // ============================================================================
  'Select Model': 'Seleccioneu el model',
  'API Key': 'API Key',
  '(default)': '(per defecte)',
  '(not set)': '(no establert)',
  Modality: 'Modalitat',
  'Context Window': 'Fin. de context',
  text: 'text',
  'text-only': 'només text',
  image: 'imatge',
  pdf: 'pdf',
  audio: 'àudio',
  video: 'vídeo',
  'not set': 'no establert',
  none: 'cap',
  unknown: 'desconegut',
  // ============================================================================
  // Diàlegs - Permisos
  // ============================================================================
  'Manage folder trust settings':
    'Gestiona la configuració de confiança de carpetes',
  'Manage permission rules': 'Gestiona les regles de permís',
  Allow: 'Permet',
  Ask: 'Pregunta',
  Deny: 'Denega',
  Workspace: 'Espai de treball',
  "Qwen Code won't ask before using allowed tools.":
    "Qwen Code no preguntarà abans d'usar les eines permeses.",
  'Qwen Code will ask before using these tools.':
    "Qwen Code preguntarà abans d'usar aquestes eines.",
  'Qwen Code is not allowed to use denied tools.':
    'Qwen Code no té permís per usar les eines denegades.',
  'Manage trusted directories for this workspace.':
    "Gestiona els directoris de confiança d'aquest espai de treball.",
  'Any use of the {{tool}} tool': "Qualsevol ús de l'eina {{tool}}",
  "{{tool}} commands matching '{{pattern}}'":
    "Ordres de {{tool}} que coincideixen amb '{{pattern}}'",
  'From user settings': "Des de la configuració d'usuari",
  'From project settings': 'Des de la configuració del projecte',
  'From session': 'Des de la sessió',
  'Project settings': 'Configuració del projecte',
  'Checked in at .qwen/settings.json': 'Registrat a .qwen/settings.json',
  'User settings': "Configuració d'usuari",
  'Saved in at ~/.qwen/settings.json': 'Desat a ~/.qwen/settings.json',
  'Add a new rule…': 'Afegeix una nova regla…',
  'Add {{type}} permission rule': 'Afegeix la regla de permís {{type}}',
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    "Les regles de permís són un nom d'eina, seguit opcionalment d'un especificador entre parèntesis.",
  'e.g.,': 'p. ex.,',
  or: 'o',
  'Enter permission rule…': 'Introduïu la regla de permís…',
  'Enter to submit · Esc to cancel': 'Return per enviar · Esc per cancel·lar',
  'Where should this rule be saved?': "On s'ha de desar aquesta regla?",
  'Enter to confirm · Esc to cancel':
    'Return per confirmar · Esc per cancel·lar',
  'Delete {{type}} rule?': 'Voleu suprimir la regla {{type}}?',
  'Are you sure you want to delete this permission rule?':
    'Esteu segur que voleu suprimir aquesta regla de permís?',
  'Permissions:': 'Permisos:',
  '(←/→ or tab to cycle)': '(←/→ o Tab per canviar)',
  'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel':
    'Premeu ↑↓ per navegar · Return per seleccionar · Escriviu per cercar · Esc per cancel·lar',
  'Search…': 'Cerca…',
  'Add directory…': 'Afegeix un directori…',
  'Add directory to workspace': "Afegeix el directori a l'espai de treball",
  'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.':
    "Qwen Code pot llegir fitxers a l'espai de treball i fer canvis quan l'acceptació automàtica de canvis està activada.",
  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    "Qwen Code podrà llegir fitxers en aquest directori i fer canvis quan l'acceptació automàtica de canvis està activada.",
  'Enter the path to the directory:': 'Introduïu el camí del directori:',
  'Enter directory path…': 'Introduïu el camí del directori…',
  'Tab to complete · Enter to add · Esc to cancel':
    'Tab per completar · Return per afegir · Esc per cancel·lar',
  'Remove directory?': 'Eliminar el directori?',
  'Are you sure you want to remove this directory from the workspace?':
    "Esteu segur que voleu eliminar aquest directori de l'espai de treball?",
  '  (Original working directory)': '  (Directori de treball original)',
  '  (from settings)': '  (des de la configuració)',
  'Directory does not exist.': 'El directori no existeix.',
  'Path is not a directory.': 'El camí no és un directori.',
  'This directory is already in the workspace.':
    "Aquest directori ja és a l'espai de treball.",
  'Already covered by existing directory: {{dir}}':
    'Ja cobert per un directori existent: {{dir}}',

  // ============================================================================
  // Barra d'estat
  // ============================================================================
  'Using:': 'En ús:',
  '{{count}} open file': '{{count}} fitxer obert',
  '{{count}} open files': '{{count}} fitxers oberts',
  '(ctrl+g to view)': '(ctrl+g per veure)',
  '{{count}} {{name}} file': '{{count}} fitxer {{name}}',
  '{{count}} {{name}} files': '{{count}} fitxers {{name}}',
  '{{count}} MCP server': '{{count}} MCP server',
  '{{count}} MCP servers': '{{count}} MCP servers',
  '{{count}} Blocked': '{{count}} bloquejats',
  '(ctrl+t to view)': '(ctrl+t per veure)',
  '(ctrl+t to toggle)': '(ctrl+t per canviar)',
  'Press Ctrl+C again to exit.': 'Premeu Ctrl+C de nou per sortir.',
  'Press Ctrl+D again to exit.': 'Premeu Ctrl+D de nou per sortir.',
  'Press Esc again to clear.': 'Premeu Esc de nou per esborrar.',

  // ============================================================================
  // Estat MCP
  // ============================================================================
  'No MCP servers configured.': 'No hi ha MCP servers configurats.',
  '◌ MCP servers are starting up ({{count}} initializing)...':
    "◌ MCP servers s'estan iniciant ({{count}} inicialitzant)...",
  'Note: First startup may take longer. Tool availability will update automatically.':
    "Nota: El primer inici pot tardar més. La disponibilitat de les eines s'actualitzarà automàticament.",
  'Configured MCP servers:': 'MCP servers configurats:',
  Ready: 'Preparat',
  'Starting... (first startup may take longer)':
    'Iniciant... (el primer inici pot tardar més)',
  Disconnected: 'Desconnectat',
  '{{count}} tool': '{{count}} eina',
  '{{count}} tools': '{{count}} eines',
  '{{count}} prompt': '{{count}} missatge',
  '{{count}} prompts': '{{count}} missatges',
  '(from {{extensionName}})': '(de {{extensionName}})',
  OAuth: 'OAuth',
  'OAuth expired': 'OAuth expirat',
  'OAuth not authenticated': 'OAuth no autenticat',
  'tools and prompts will appear when ready':
    'les eines i els missatges apareixeran quan estiguin a punt',
  '{{count}} tools cached': '{{count}} eines en memòria cau',
  'Tools:': 'Eines:',
  'Parameters:': 'Paràmetres:',
  'Prompts:': 'Missatges:',
  'Resources:': 'Recursos:',
  Blocked: 'Bloquejat',
  '★ Tips:': '★ Consells:',
  Use: 'Useu',
  'to show server and tool descriptions':
    'per mostrar les descripcions del servidor i de les eines',
  'to show tool parameter schemas': 'per mostrar tool parameter schemas',
  'to hide descriptions': 'per amagar les descripcions',
  'to authenticate with OAuth-enabled servers':
    'per autenticar-vos amb servidors OAuth',
  Press: 'Premeu',
  'to toggle tool descriptions on/off':
    'per activar/desactivar les descripcions de les eines',
  "Starting OAuth authentication for MCP server '{{name}}'...":
    "Iniciant l'autenticació OAuth per a MCP server '{{name}}'...",
  // ============================================================================
  // Consells d'inici
  // ============================================================================
  'Tips:': 'Consells:',
  'Use /compress when the conversation gets long to summarize history and free up context.':
    "Useu /compress quan la conversa sigui llarga per resumir l'historial i alliberar context.",
  'Start a fresh idea with /clear or /new; the previous session stays available in history.':
    "Comenceu una idea nova amb /clear o /new; la sessió anterior segueix disponible a l'historial.",
  'Use /bug to submit issues to the maintainers when something goes off.':
    'Useu /bug per enviar incidències als mantenidors quan alguna cosa vagi malament.',
  'Switch auth type quickly with /auth.':
    "Canvieu ràpidament el tipus d'autenticació amb /auth.",
  'You can run any shell commands from Qwen Code using ! (e.g. !ls).':
    'Podeu executar qualsevol ordre shell des de Qwen Code usant ! (p. ex. !ls).',
  'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.':
    "Escriviu / per obrir el menú emergent d'ordres; Tab completa automàticament les ordres de barra i els missatges desats.",
  'You can resume a previous conversation by running qwen --continue or qwen --resume.':
    'Podeu reprendre una conversa anterior executant qwen --continue o qwen --resume.',
  'You can switch permission mode quickly with Shift+Tab or /approval-mode.':
    'Podeu canviar ràpidament el mode de permisos amb Shift+Tab o /approval-mode.',
  'You can switch permission mode quickly with Tab or /approval-mode.':
    'Podeu canviar ràpidament el mode de permisos amb Tab o /approval-mode.',
  'Try /insight to generate personalized insights from your chat history.':
    'Proveu /insight per generar idees personalitzades a partir del vostre historial de xat.',
  'Add a QWEN.md file to give Qwen Code persistent project context.':
    'Afegiu un fitxer QWEN.md per donar a Qwen Code un context persistent del projecte.',
  'Use /btw to ask a quick side question without disrupting the conversation.':
    'Useu /btw per fer una pregunta ràpida sense interrompre la conversa.',
  'Context is almost full! Run /compress now or start /new to continue.':
    'El context gairebé és ple! Executeu /compress ara o inicieu /new per continuar.',
  'Context is getting full. Use /compress to free up space.':
    "El context s'omple. Useu /compress per alliberar espai.",
  'Long conversation? /compress summarizes history to free context.':
    "Conversa llarga? /compress resumeix l'historial per alliberar context.",

  // ============================================================================
  // Pantalla de sortida / Estadístiques
  // ============================================================================
  'Agent powering down. Goodbye!': "L'agent s'apaga. Fins aviat!",
  'To continue this session, run': 'Per continuar aquesta sessió, executeu',
  'Interaction Summary': 'Resum de la interacció',
  'Session ID:': 'ID de sessió:',
  'Tool Calls:': 'Crides a eines:',
  'Success Rate:': "Taxa d'èxit:",
  'User Agreement:': "Acord de l'usuari:",
  reviewed: 'revisades',
  'Code Changes:': 'Canvis de codi:',
  Performance: 'Rendiment',
  'Generation Metrics': 'Mètriques de generació',
  'Latest Request': 'Darrera sol·licitud',
  'Generation Time': 'Temps de generació',
  'Average TTFT': 'TTFT mitjà',
  'Session TPS': 'TPS de la sessió',
  'Wall Time:': 'Temps real:',
  'Agent Active:': 'Agent actiu:',
  'API Time:': "Temps de l'API:",
  'Tool Time:': "Temps d'eines:",
  'Session Stats': 'Estadístiques de la sessió',
  'Model Usage': 'Ús del model',
  Reqs: 'Sol·licituds',
  'Input Tokens': "Tokens d'entrada",
  'Output Tokens': 'Tokens de sortida',
  'Output (incl. Reasoning)': 'Sortida (amb raonament)',
  'Savings Highlight:': 'Estalvis destacats:',
  'of input tokens were served from the cache, reducing costs.':
    "dels tokens d'entrada s'han servit des de la memòria cau, reduint els costos.",
  'Tip: For a full token breakdown, run `/stats model`.':
    'Consell: Per a un desglossament complet de tokens, executeu `/stats model`.',
  'Model Stats For Nerds': 'Estadístiques del model per a nerds',
  'Tool Stats For Nerds': "Estadístiques d'eines per a nerds",
  Metric: 'Mètrica',
  API: 'API',
  Requests: 'Sol·licituds',
  Errors: 'Errors',
  'Avg Latency': 'Latència mitjana',
  Tokens: 'Tokens',
  Total: 'Total',
  Prompt: 'Missatge',
  Cached: 'En memòria cau',
  Thoughts: 'Pensaments',
  Output: 'Sortida',
  'No API calls have been made in this session.':
    "No s'ha realitzat cap crida a l'API en aquesta sessió.",
  'Tool Name': "Nom de l'eina",
  Calls: 'Crides',
  'Success Rate': "Taxa d'èxit",
  'Avg Duration': 'Durada mitjana',
  'User Decision Summary': "Resum de decisions de l'usuari",
  'Total Reviewed Suggestions:': 'Total de suggeriments revisats:',
  ' » Accepted:': ' » Acceptats:',
  ' » Rejected:': ' » Rebutjats:',
  ' » Modified:': ' » Modificats:',
  ' Overall Agreement Rate:': " Taxa d'acord global:",
  'No tool calls have been made in this session.':
    "No s'ha realitzat cap crida a eines en aquesta sessió.",
  'Session start time is unavailable, cannot calculate stats.':
    "L'hora d'inici de la sessió no està disponible, no es poden calcular les estadístiques.",
  Activity: 'Activitat',
  Efficiency: 'Eficiència',
  Today: 'Avui',
  'Token Trend': 'Tendència de Tokens',
  'Cache Hit Rate': "Taxa d'encert de cache",
  'Tool Success': "Èxit d'eines",
  'Tool Leaderboard': "Classificació d'eines",
  Time: 'Temps',
  Success: 'Èxit',
  Cache: 'Cache',
  Latency: 'Latència',
  'Code Impact': 'Impacte al codi',
  net: 'net',
  streak: 'ratxa',
  best: 'rècord',

  // ============================================================================
  // Migració del format d'ordres
  // ============================================================================
  'Command Format Migration': "Migració del format d'ordres",
  'Found {{count}} TOML command file:':
    "S'ha trobat {{count}} fitxer d'ordres TOML:",
  'Found {{count}} TOML command files:':
    "S'han trobat {{count}} fitxers d'ordres TOML:",
  'Current tasks': 'Tasques actuals',
  'Background tasks': 'Tasques en segon pla',
  'No tasks currently running': 'No hi ha cap tasca en execució',
  'No entry to show.': 'No hi ha cap entrada per mostrar.',
  'needs approval': 'necessita aprovació',
  'Large workflow': 'Workflow gran',
  'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).':
    'Workflow gran: {{agents}} agents programats (llindar d’avís {{cap}}).',
  'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).':
    'Workflow gran: ~{{tokens}} tokens de sortida previstos (llindar d’avís {{cap}}).',
  'rejected — edit config to re-approve':
    'rebutjat — editeu la configuració per tornar a aprovar',
  'Background agent needs approval': "L'agent en segon pla necessita aprovació",
  'Approve or deny the request above': 'Aprova o denega la sol·licitud de dalt',
  'from nested agent': "de l'agent imbricat",
  'Requested by {{agent}}': 'Sol·licitat per {{agent}}',
  '"{{agent}}" needs your approval. Send or clear your input to answer.':
    '"{{agent}}" necessita la teva aprovació. Envia o esborra el text per respondre.',
  Running: 'En execució',
  Pausing: 'Pausant',
  Paused: 'En pausa',
  'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.':
    "La pausa és cooperativa; el treball en curs pot acabar abans que el flux de treball es posi en pausa. Una crida d'agent que espera una aprovació d'eina manté l'execució en aquest estat i continua comptant per al límit de temps actiu fins que es respongui l'aprovació.",
  'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.':
    "En pausa: no s'iniciaran agents nous; el codi de l'script entre crides d'agent continua executant-se. Prem p per reprendre. /clear, /branch i el canvi de sessió cancel·len les execucions en pausa.",
  'Pause/resume was rejected; the workflow state changed. Try again.':
    "La pausa o la represa ha estat rebutjada; l'estat del flux de treball ha canviat. Torna-ho a provar.",
  'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.':
    'Consell: usa `/workflows p <runId>` o Tasques en segon pla + p per posar en pausa/reprendre cooperativament; usa `/workflows <runId>` per veure els detalls.',
  Completed: 'Completada',
  Failed: 'Fallida',
  Stopped: 'Aturada',
  Shell: 'Shell',
  Monitor: 'Monitor',
  Command: 'Ordre',
  Dream: 'Dream',
  '[dream] memory consolidation': '[dream] consolidació de memòria',
  '[dream] memory consolidation (reviewing {{count}} session)':
    '[dream] consolidació de memòria (revisant {{count}} sessió)',
  '[dream] memory consolidation (reviewing {{count}} sessions)':
    '[dream] consolidació de memòria (revisant {{count}} sessions)',
  '... and {{count}} more': '... i {{count}} més',
  'The TOML format is deprecated. Would you like to migrate them to Markdown format?':
    'El format TOML és obsolet. Voleu migrar-los al format Markdown?',
  '(Backups will be created and original files will be preserved)':
    '(Es crearan còpies de seguretat i els fitxers originals es conservaran)',

  // ============================================================================
  // Frases de càrrega
  // ============================================================================
  'Waiting for user confirmation...': "Esperant la confirmació de l'usuari...",
  // ============================================================================
  // Frases de càrrega enginyoses
  // ============================================================================

  // ============================================================================
  // Entrada de configuració d'extensions
  // ============================================================================
  'Enter value...': 'Introduïu el valor...',
  'Enter sensitive value...': 'Introduïu el valor sensible...',
  'Press Enter to submit, Escape to cancel':
    'Premeu Return per enviar, Escape per cancel·lar',

  // ============================================================================
  // Eina de migració d'ordres
  // ============================================================================
  'Markdown file already exists: {{filename}}':
    'El fitxer Markdown ja existeix: {{filename}}',
  'TOML Command Format Deprecation Notice':
    "Avís d'obsolescència del format d'ordres TOML",
  'Found {{count}} command file(s) in TOML format:':
    "S'ha(n) trobat {{count}} fitxer(s) d'ordres en format TOML:",
  'The TOML format for commands is being deprecated in favor of Markdown format.':
    "El format TOML per a ordres s'està fent obsolet en favor del format Markdown.",
  'Markdown format is more readable and easier to edit.':
    "El format Markdown és més llegible i fàcil d'editar.",
  'You can migrate these files automatically using:':
    'Podeu migrar aquests fitxers automàticament usant:',
  'Or manually convert each file:': 'O convertiu cada fitxer manualment:',
  'TOML: prompt = "..." / description = "..."':
    'TOML: prompt = "..." / description = "..."',
  'Markdown: YAML frontmatter + content':
    'Markdown: capçalera YAML + contingut',
  'The migration tool will:': "L'eina de migració farà:",
  'Convert TOML files to Markdown': 'Convertir fitxers TOML a Markdown',
  'Create backups of original files':
    'Crear còpies de seguretat dels fitxers originals',
  'Preserve all command functionality':
    'Preservar tota la funcionalitat de les ordres',
  'TOML format will continue to work for now, but migration is recommended.':
    'El format TOML seguirà funcionant de moment, però es recomana la migració.',

  // ============================================================================
  // Extensions - Ordre d'explorar
  // ============================================================================
  'Open extensions page in your browser':
    "Obrir la pàgina d'extensions al vostre navegador",
  'Unknown extensions source: {{source}}.':
    "Font d'extensions desconeguda: {{source}}.",
  'Would open extensions page in your browser: {{url}} (skipped in test environment)':
    "Obriria la pàgina d'extensions al vostre navegador: {{url}} (omès en entorn de proves)",
  'View available extensions at {{url}}':
    'Veure les extensions disponibles a {{url}}',
  'Opening extensions page in your browser: {{url}}':
    "Obrint la pàgina d'extensions al vostre navegador: {{url}}",
  'Failed to open browser. Check out the extensions gallery at {{url}}':
    "Error en obrir el navegador. Visiteu la galeria d'extensions a {{url}}",
  'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})':
    'Reintentant en {{seconds}} segons… (intent {{attempt}}/{{maxRetries}})',
  'Press Ctrl+Y to retry': 'Premeu Ctrl+Y per reintentar',
  'No failed request to retry.':
    'No hi ha cap sol·licitud fallida per reintentar.',
  'to retry last request': "per reintentar l'última sol·licitud",

  // ============================================================================
  // Autenticació de Coding Plan
  // ============================================================================
  'API key cannot be empty.': 'La API Key no pot estar buida.',
  'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.':
    'API Key no vàlida. Les API Keys de Coding Plan comencen per "sk-sp-". Comproveu-la.',
  'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.':
    'API Key no vàlida. Les claus pay-as-you-go comencen per "sk-" o "sk-ws-". Les claus Token Plan ("sk-sp-") necessiten l\'entrada Token Plan.',
  'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.':
    'API Key no vàlida. Les Token Plan API Keys comencen per "sk-sp-". Genereu-ne una des de la consola Token Plan o useu l\'entrada Standard API Key per a una clau pay-as-you-go.',
  'You can get your Coding Plan API key here':
    'Podeu obtenir la vostra API Key de Coding Plan aquí',
  'Failed to update Coding Plan configuration: {{message}}':
    'Error en actualitzar la configuració de Coding Plan: {{message}}',

  // ============================================================================
  // Configuració de API Key personalitzada
  // ============================================================================
  'You can configure your API key and models in settings.json':
    'Podeu configurar la vostra API Key i els models a settings.json',
  'Refer to the documentation for setup instructions':
    'Consulteu la documentació per a les instruccions de configuració',

  // ============================================================================
  // Diàleg d'autenticació - Títols i etiquetes
  // ============================================================================
  'Coding Plan': 'Coding Plan',
  Custom: 'Personalitzat',
  'Select Region for Coding Plan': 'Seleccioneu la regió per a Coding Plan',
  'Choose based on where your account is registered':
    "Trieu en funció d'on teniu registrat el compte",
  'Enter Coding Plan API Key': 'Introduïu la API Key de Coding Plan',

  // ============================================================================
  // Actualitzacions internacionals de Coding Plan
  // ============================================================================
  'New model configurations are available for {{region}}. Update now?':
    'Hi ha noves configuracions de model disponibles per a {{region}}. Actualitzeu ara?',
  '{{region}} configuration updated successfully. Model switched to "{{model}}".':
    'La configuració de {{region}} s\'ha actualitzat correctament. El model ha canviat a "{{model}}".',
  // ============================================================================
  // Component d'ús del context
  // ============================================================================
  'Context Usage': 'Ús del context',
  '% used': '% usat',
  '% context used': '% del context usat',
  'Context exceeds limit! Use /compress or /clear to reduce.':
    'El context supera el límit! Useu /compress o /clear per reduir-lo.',
  'No API response yet. Send a message to see actual usage.':
    "Encara no hi ha cap resposta de l'API. Envieu un missatge per veure l'ús real.",
  'Estimated usage, including the conversation':
    'Ús estimat, inclosa la conversa',
  'No provider usage yet. These are local estimates, including the conversation.':
    "Encara no hi ha dades d'ús del proveïdor. Són estimacions locals, inclosa la conversa.",
  'Estimated pre-conversation overhead':
    'Càrrega estimada prèvia a la conversa',
  'Context window': 'Finestra de context',
  tokens: 'tokens',
  Used: 'Usat',
  Free: 'Lliure',
  'Autocompact buffer': 'Reserva de compactació',
  'Usage by category': 'Ús per categoria',
  'System prompt': 'Missatge del sistema',
  'Built-in tools': 'Eines integrades',
  'MCP tools': 'MCP tools',
  'Instruction files': 'Fitxers d’instruccions',
  'Auto memory': 'Memòria automàtica',
  'Memory files': 'Fitxers de memòria',
  Skills: 'Habilitats',
  Messages: 'Missatges',
  'Startup context': "Context d'inici",
  Unattributed: 'No atribuït',
  'Cached prefix': 'Prefix en memòria cau',
  'Run /context detail for per-item breakdown.':
    'Executeu /context detail per a un desglossament per element.',
  'Show context window usage breakdown. Use "/context detail" for per-item breakdown.':
    'Mostrar el desglossament de l\'ús de la finestra de context. Useu "/context detail" per a un desglossament per element.',
  'body loaded': 'cos carregat',
  memory: 'memòria',
  '{{region}} configuration updated successfully.':
    "La configuració de {{region}} s'ha actualitzat correctament.",
  'Authenticated successfully with {{region}}. API key and model configs saved to settings.json.':
    "S'ha autenticat correctament amb {{region}}. La API Key i les configuracions del model s'han desat a settings.json.",
  'Tip: Use /model to switch between available Coding Plan models.':
    'Consell: Useu /model per canviar entre els models de Coding Plan disponibles.',
  'Type something...': 'Escriviu alguna cosa...',
  Submit: 'Envia',
  'Submit answers': 'Envia les respostes',
  Cancel: 'Cancel·la',
  'Your answers:': 'Les vostres respostes:',
  '(not answered)': '(sense resposta)',
  '(Recommended)': '(Recomanat)',
  'Ready to submit your answers?':
    'Preparats per enviar les vostres respostes?',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select':
    '↑/↓: Navegar | ←/→: Canviar de pestanya | Return: Seleccionar',
  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navegar | ←/→: Canviar de pestanya | Space: Alternar | Return: Confirmar | Esc: Cancel·lar',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel':
    '↑/↓: Navegar | ←/→: Canviar de pestanya | Return: Seleccionar | Esc: Cancel·lar',
  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navegar | Space: Alternar | Return: Confirmar | Esc: Cancel·lar',
  '↑/↓: Navigate | Enter: Select | Esc: Cancel':
    '↑/↓: Navegar | Return: Seleccionar | Esc: Cancel·lar',
  'Authenticate using Qwen OAuth': "Autentica't amb Qwen OAuth",
  'Authenticate using Alibaba Cloud Coding Plan':
    "Autentica't amb el Coding Plan d'Alibaba Cloud",
  'Region for Coding Plan (china/global)':
    'Regió per a Coding Plan (china/global)',
  'API key for Coding Plan': 'API Key per a Coding Plan',
  'Show current authentication status': "Mostra l'estat d'autenticació actual",
  'Authentication completed successfully.':
    "L'autenticació s'ha completat correctament.",
  'Starting Qwen OAuth authentication...':
    "S'està iniciant l'autenticació de Qwen OAuth...",
  'Successfully authenticated with Qwen OAuth.':
    "S'ha autenticat correctament amb Qwen OAuth.",
  'Failed to authenticate with Qwen OAuth: {{error}}':
    'Error en autenticar-se amb Qwen OAuth: {{error}}',
  'Processing Alibaba Cloud Coding Plan authentication...':
    "Processant l'autenticació de Coding Plan d'Alibaba Cloud...",
  'Successfully authenticated with Alibaba Cloud Coding Plan.':
    "S'ha autenticat correctament amb el Coding Plan d'Alibaba Cloud.",
  'Failed to authenticate with Coding Plan: {{error}}':
    'Error en autenticar-se amb el Coding Plan: {{error}}',
  '阿里云百炼 (aliyun.com)': '阿里云百炼 (aliyun.com)',
  Global: 'Global',
  'Alibaba Cloud (alibabacloud.com)': 'Alibaba Cloud (alibabacloud.com)',
  'Select region for Coding Plan:': 'Seleccioneu la regió per a Coding Plan:',
  'Enter your Coding Plan API key: ':
    'Introduïu la vostra API Key de Coding Plan: ',
  'Select authentication method:': "Seleccioneu el mètode d'autenticació:",
  '\n=== Authentication Status ===\n': "\n=== Estat d'autenticació ===\n",
  '⚠  No authentication method configured.\n':
    "⚠  Cap mètode d'autenticació configurat.\n",
  'Run one of the following commands to get started:\n':
    'Executeu una de les ordres següents per començar:\n',
  '  qwen auth qwen-oauth     - Authenticate with Qwen OAuth (discontinued)':
    '  qwen auth qwen-oauth     - Autenticar-se amb Qwen OAuth (descontinuat)',
  'Or simply run:': 'O simplement executeu:',
  '  qwen auth                - Interactive authentication setup\n':
    "  qwen auth                - Configuració interactiva de l'autenticació\n",
  '✓ Authentication Method: Qwen OAuth': "✓ Mètode d'autenticació: Qwen OAuth",
  '  Type: Free tier (discontinued 2026-04-15)':
    '  Tipus: Nivell gratuït (descontinuat el 15-04-2026)',
  '  Limit: No longer available': '  Límit: Ja no disponible',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.':
    'El nivell gratuït de Qwen OAuth es va descontinuar el 15-04-2026. Executeu /auth per canviar a Coding Plan, OpenRouter, Fireworks AI o un altre proveïdor.',
  '✓ Authentication Method: Alibaba Cloud Coding Plan':
    "✓ Mètode d'autenticació: Coding Plan d'Alibaba Cloud",
  'Global - Alibaba Cloud': 'Global - Alibaba Cloud',
  '  Region: {{region}}': '  Regió: {{region}}',
  '  Current Model: {{model}}': '  Model actual: {{model}}',
  '  Config Version: {{version}}': '  Versió de configuració: {{version}}',
  '  Status: API key configured\n': '  Estat: API Key configurada\n',
  '⚠  Authentication Method: Alibaba Cloud Coding Plan (Incomplete)':
    "⚠  Mètode d'autenticació: Coding Plan d'Alibaba Cloud (Incomplet)",
  '  Issue: API key not found in environment or settings\n':
    "  Problema: API Key no trobada a l'entorn o la configuració\n",
  '  Run `qwen auth coding-plan` to re-configure.\n':
    '  Executeu `qwen auth coding-plan` per tornar a configurar.\n',
  '✓ Authentication Method: {{type}}': "✓ Mètode d'autenticació: {{type}}",
  '  Status: Configured\n': '  Estat: Configurat\n',
  'Failed to check authentication status: {{error}}':
    "Error en comprovar l'estat d'autenticació: {{error}}",
  'Select an option:': 'Seleccioneu una opció:',
  'Raw mode not available. Please run in an interactive terminal.':
    'El mode raw no està disponible. Executeu en un terminal interactiu.',
  '(Use ↑ ↓ arrows to navigate, Enter to select, Ctrl+C to exit)\n':
    '(Useu les fletxes ↑ ↓ per navegar, Return per seleccionar, Ctrl+C per sortir)\n',
  'Switch to plan mode or exit plan mode':
    'Canviar al mode de planificació o sortir del mode de planificació',
  'Set the reasoning effort for the current model.':
    'Defineix la intensitat de raonament del model actual.',
  'The current model does not expose reasoning effort tiers.':
    'El model actual no permet triar el nivell de raonament.',
  'Exited plan mode. Previous approval mode restored.':
    "S'ha sortit del mode de planificació. S'ha restaurat el mode d'aprovació anterior.",
  'Enabled plan mode. The agent will analyze and plan without executing tools.':
    "S'ha activat el mode de planificació. L'agent analitzarà i planificarà sense executar eines.",
  'Already in plan mode. Use "/plan exit" to exit plan mode.':
    'Ja esteu en mode de planificació. Useu "/plan exit" per sortir del mode de planificació.',
  'Not in plan mode. Use "/plan" to enter plan mode first.':
    'No esteu en mode de planificació. Useu "/plan" per entrar al mode de planificació primer.',
  "Set up Qwen Code's status line UI":
    "Configura la interfície de la barra d'estat de Qwen Code",

  // === Core: added from PR #3328 ===
  'Open the memory manager.': 'Obre el gestor de memòria.',
  'Save a durable memory to the memory system.':
    'Desa una memòria duradora al sistema de memòria.',
  'Ask a quick side question without affecting the main conversation':
    'Fes una pregunta ràpida sense afectar la conversa principal',
  'Get a second opinion on the current conversation from a reviewer model':
    "Obtén una segona opinió sobre la conversa actual d'un model revisor",
  'Consulting advisor...': "Consultant l'assessor...",
  'Advisor review failed: {{error}}':
    "La revisió de l'assessor ha fallat: {{error}}",
  'No conversation context available for /advisor':
    'No hi ha context de conversa disponible per a /advisor',
  'No conversation context available for /btw':
    'No hi ha context de conversa disponible per a /btw',
  'Focus too long (max {{max}} chars)':
    'El focus és massa llarg (màx. {{max}} caràcters)',
  'Another operation is in progress, wait for it to complete before running /advisor':
    "Una altra operació està en curs, espereu que es completi abans d'executar /advisor",
  'No response received.': "No s'ha rebut cap resposta.",
  'No model configured.': 'No hi ha cap model configurat.',
  'Browser-based authentication with third-party providers (e.g. OpenRouter, ModelScope)':
    'Autenticació basada en navegador amb proveïdors de tercers (p. ex. OpenRouter, ModelScope)',
  'Manage Arena sessions': "Gestiona les sessions de l'Arena",
  'Start an Arena session with multiple models competing on the same task':
    "Inicia una sessió de l'Arena amb múltiples models competint en la mateixa tasca",
  'Stop the current Arena session': "Atura la sessió de l'Arena actual",
  'Show the current Arena session status':
    "Mostra l'estat de la sessió de l'Arena actual",
  'Select a model result and merge its diff into the current workspace':
    "Selecciona un resultat de model i en fusiona les diferències a l'espai de treball actual",
  'No running Arena session found.':
    "No s'ha trobat cap sessió d'Arena en execució.",
  'No Arena session found. Start one with /arena start.':
    "No s'ha trobat cap sessió d'Arena. Inicieu-ne una amb /arena start.",
  'Arena session is still running. Wait for it to complete or use /arena stop first.':
    "La sessió d'Arena encara s'està executant. Espereu que finalitzi o utilitzeu primer /arena stop.",
  'No successful agent results to select from. All agents failed or were cancelled.':
    "No hi ha resultats d'agent amb èxit per seleccionar. Tots els agents han fallat o s'han cancel·lat.",
  'Use /arena stop to end the session.':
    'Utilitzeu /arena stop per finalitzar la sessió.',
  'No idle agent found matching "{{name}}".':
    'No s\'ha trobat cap agent inactiu que coincideixi amb "{{name}}".',
  'Failed to apply changes from {{label}}: {{error}}':
    "No s'han pogut aplicar els canvis de {{label}}: {{error}}",
  'Applied changes from {{label}} to workspace. Arena session complete.':
    "S'han aplicat els canvis de {{label}} a l'espai de treball. Sessió d'Arena completada.",
  'Discard all Arena results and clean up worktrees?':
    "Descartar tots els resultats d'Arena i netejar els arbres de treball?",
  'Arena results discarded. All worktrees cleaned up.':
    "Resultats d'Arena descartats. S'han netejat tots els arbres de treball.",
  'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.':
    "Arena no és compatible amb el mode no interactiu. Utilitzeu el mode interactiu per iniciar una sessió d'Arena.",
  'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.':
    "Arena no és compatible amb el mode no interactiu. Utilitzeu el mode interactiu per aturar una sessió d'Arena.",
  'Arena is not supported in non-interactive mode.':
    'Arena no és compatible amb el mode no interactiu.',
  'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.':
    "Ja existeix una sessió d'Arena. Utilitzeu /arena stop o /arena select per finalitzar-la abans d'iniciar-ne una de nova.",
  'Usage: /arena start --models model1,model2 <task>':
    'Ús: /arena start --models model1,model2 <tasca>',
  'Models to compete (required, at least 2)':
    'Models per competir (obligatori, almenys 2)',
  'Format: authType:modelId or just modelId':
    'Format: authType:modelId o només modelId',
  'Arena requires at least 2 models. Use --models model1,model2 to specify.':
    'Arena requereix almenys 2 models. Utilitzeu --models model1,model2 per especificar-los.',
  'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}':
    'Arena iniciada amb {{count}} agents a la tasca: "{{task}}"\nModels:\n{{modelList}}',
  'Arena panes are running in tmux. Attach with: `{{command}}`':
    "Els panells d'Arena s'estan executant a tmux. Adjunteu-vos amb: `{{command}}`",
  '[{{label}}] failed: {{error}}': '[{{label}}] ha fallat: {{error}}',
  'Loading suggestions...': "S'estan carregant els suggeriments...",
  'Show per-item context usage breakdown.':
    "Mostrar el desglossament de l'ús del context per element.",
  'Lock release warning': "Avís d'alliberament del bloqueig",
  'Metadata write warning': "Avís d'escriptura de metadades",
  "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.":
    'Els dreams posteriors es poden ometre com a bloquejats fins que la propera neteja de sessions obsoletes elimini el fitxer.',
  "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.":
    "La porta del planificador no ha vist la marca de temps d'aquest dream; el proper cicle de dream es pot tornar a executar abans del normal.",
  'Manage extension settings': 'Gestiona la configuració de les extensions',
  'Desc:': 'Descripció:',
  'Ref:': 'Referència:',
  '中国 (China)': 'Xina',
  '中国 (China) - 阿里云百炼': 'Xina - 阿里云百炼',

  // Stats Dashboard — Category 2
  'Activity Heatmap': "Mapa d'activitat",
  Less: 'Menys',
  More: 'Més',
  Sessions: 'Sessions',
  Duration: 'Durada',
  Projects: 'Projectes',
  'Loading stats...': 'Carregant estadístiques...',
  '(no data)': '(sense dades)',
  d: 'd',
  h: 'h',
  m: 'm',
  Input: 'Entrada',
  Models: 'Models',
  'All time': 'Tot el temps',
  'Last 7 days': 'Últims 7 dies',
  'Last 30 days': 'Últims 30 dies',
  'Show usage statistics dashboard.': "Mostra el tauler d'estadístiques d'ús.",

  // Stats Dashboard — keyboard hints (not translated)
  'tab \xB7 esc': 'tab \xB7 esc',
  'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc':
    'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc',
  'tab \xB7 r dates \xB7 esc': 'tab \xB7 r dates \xB7 esc',

  // Stats Dashboard — missing labels
  'API Requests': "Sol·licituds d'API",
  'Tool Calls': "Crides d'eines",
  'Success rate': "Taxa d'èxit",
  'Code Changes': 'Canvis de codi',
  Tool: 'Eina',
  reqs: 'sol.',
  in: 'ent.',
  out: 'sort.',
  'In/Out': 'Ent/Sort',

  // === History collapse/expand commands ===
  'Set history to collapse by default when resuming a session':
    'Establir la història per reduir-se per defecte en reprendre una sessió',
  'Set history to expand by default when resuming a session':
    'Establir la història per expandir-se per defecte en reprendre una sessió',
  'Expand the currently collapsed history transcript':
    'Expandir la transcripció de la història actualment reduïda',
  'Control history display preferences and visibility':
    'Controlar les preferències de visualització de la història i la visibilitat',
  'History will be collapsed by default for future resumed sessions.':
    'La història es reduirà per defecte per a futures sessions represes.',
  'History will be expanded by default for future resumed sessions.':
    "La història s'expandirà per defecte per a futures sessions represes.",
  'History is already expanded in this session.':
    'La història ja està expandida en aquesta sessió.',
  'Usage: /history collapse-on-resume|expand-on-resume|expand-now':
    'Ús: /history collapse-on-resume|expand-on-resume|expand-now',
  'History collapsed: {{n}} messages hidden. Use /history expand-now to show.':
    'Història reduïda: {{n}} missatges ocults. Utilitzeu /history expand-now per mostrar.',
  // Update command
  'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.':
    'Les actualitzacions a una versió concreta requereixen una instal·lació independent. Instal·leu manualment la versió {{version}} amb el vostre mètode d’instal·lació.',
  'Check for Qwen Code updates and install if available':
    'Comprova les actualitzacions de Qwen Code i instal·la si estan disponibles',
  'Qwen Code update available! {{current}} → {{latest}}':
    'Actualització de Qwen Code disponible! {{current}} → {{latest}}',
  'A new version of Qwen Code is available! {{current}} → {{latest}}':
    'Hi ha una versió nova de Qwen Code disponible! {{current}} → {{latest}}',
  'Qwen Code {{version}} is up to date!':
    'Qwen Code {{version}} està actualitzat!',
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.':
    "No s'han pogut comprovar les actualitzacions ({{reason}}). Comproveu la xarxa o la configuració del registre.",
  'Update check skipped ({{reason}}) — run /update to retry.':
    "S'ha omès la comprovació d'actualitzacions ({{reason}}) — executeu /update per tornar-ho a provar.",
  'registry did not respond within {{seconds}}s':
    'el registre no ha respost en {{seconds}}s',
  'registry unreachable': 'no es pot accedir al registre',
  'registry error': 'error del registre',
  'Unable to check for updates: {{reason}}':
    'No es poden comprovar les actualitzacions: {{reason}}',
  'Update successful! The new version will be used on your next run.':
    "Actualització correcta! La nova versió s'utilitzarà en la propera execució.",
  'An update is already in progress. Restart Qwen Code when it finishes.':
    'Ja hi ha una actualització en curs. Reinicieu Qwen Code quan acabi.',
  'Update downloaded. It will be applied after you exit this session.':
    "Actualització descarregada. S'aplicarà després de sortir d'aquesta sessió.",
  'Update failed: {{error}}': 'Actualització fallida: {{error}}',
  'Downloading update...': "S'està baixant l'actualització...",
  'Update successful! Please restart Qwen Code to use the new version. Switching model providers before restarting may not work correctly.':
    'Actualització correcta! Reinicieu Qwen Code per utilitzar la nova versió. Canviar de proveïdor de models abans de reiniciar pot no funcionar correctament.',
  'Automatic update failed. Please try updating manually.':
    "L'actualització automàtica ha fallat. Proveu d'actualitzar manualment.",
  'Automatic update failed: {{error}}. Re-run the installer to update manually.':
    'Ha fallat l’actualització automàtica: {{error}}. Torneu a executar l’instal·lador per actualitzar manualment.',
  'Running from a local git clone. Please update with "git pull".':
    'S’està executant des d’un clon Git local. Actualitzeu amb "git pull".',
  'Running via npx, update not applicable.':
    'S’està executant via npx, l’actualització no és aplicable.',
  'Running via pnpx, update not applicable.':
    'S’està executant via pnpx, l’actualització no és aplicable.',
  'Running via bunx, update not applicable.':
    'S’està executant via bunx, l’actualització no és aplicable.',
  'Installed via Homebrew. Please update with "brew upgrade".':
    'Instal·lat via Homebrew. Actualitzeu amb "brew upgrade".',
  "Locally installed. Please update via your project's package.json.":
    'Instal·lat localment. Actualitzeu mitjançant el package.json del vostre projecte.',
  'Update requires sudo. Please run:':
    'L’actualització requereix sudo. Executeu:',
  'Standalone install detected. Attempting to automatically update now...':
    'S’ha detectat una instal·lació independent. S’intenta actualitzar automàticament...',
  'Standalone install detected. Please rerun the standalone installer to update:':
    'S’ha detectat una instal·lació independent. Torneu a executar l’instal·lador independent per actualitzar:',
  'Run the following to update:': 'Executeu el següent per actualitzar:',
  'Unable to auto-update this standalone installation. Please reinstall from:':
    'No es pot actualitzar automàticament aquesta instal·lació autònoma. Reinstal·leu des de:',
  'Manual update required. Please reinstall Qwen Code.':
    'Actualització manual requerida. Reinstal·leu Qwen Code.',
  'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.':
    'Aquesta sessió utilitza la imatge de sandbox personalitzada {{image}}. Actualitzeu la imatge i reinicieu Qwen Code.',
  'Update Qwen Code on the host, then restart the sandbox.':
    "Actualitzeu Qwen Code a l'amfitrió i reinicieu l'entorn aïllat.",
  'The update will be installed after you exit this session.':
    "L'actualització s'instal·larà després de sortir d'aquesta sessió.",
  'Run /update to install the update on the host.':
    "Executeu /update per instal·lar l'actualització a l'amfitrió.",
  'Run /update to install the update.':
    "Executeu /update per instal·lar l'actualització.",

  // ============================================================================
  // reload-plugins command
  // ============================================================================
  '{{count}} extension': '{{count}} extension',
  '{{count}} extensions': '{{count}} extensions',
  '{{count}} command': '{{count}} command',
  '{{count}} commands': '{{count}} commands',
  '{{count}} skill': '{{count}} skill',
  '{{count}} skills': '{{count}} skills',
  '{{count}} agent': '{{count}} agent',
  '{{count}} agents': '{{count}} agents',
  '{{count}} workflow': '{{count}} workflow',
  '{{count}} workflows': '{{count}} workflows',
  '{{count}} hook': '{{count}} hook',
  '{{count}} hooks': '{{count}} hooks',
  '{{count}} extension MCP server': '{{count}} extension MCP server',
  '{{count}} extension MCP servers': '{{count}} extension MCP servers',
  '{{count}} extension LSP server': '{{count}} extension LSP server',
  '{{count}} extension LSP servers': '{{count}} extension LSP servers',
  'Reload extension changes from disk': 'Reload extension changes from disk',
  'Reloaded extensions: {{summary}}': 'Reloaded extensions: {{summary}}',
  'Reload failed: {{message}}': 'Reload failed: {{message}}',
  'Reload failed.': 'Reload failed.',
  'Extensions changed on disk. Run /reload-plugins to apply updates.':
    'Extensions changed on disk. Run /reload-plugins to apply updates.',
  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.':
    'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.',
  'Failed to refresh extension content. Run /reload-plugins to apply updates.':
    'Failed to refresh extension content. Run /reload-plugins to apply updates.',
  'Extension reload did not complete. Run /reload-plugins to try again.':
    'Extension reload did not complete. Run /reload-plugins to try again.',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording. See the debug log for details.':
    "L'enregistrament de la sessió s'ha aturat després d'un error d'escriptura. Els missatges nous de la sessió afectada no es desaran. Comproveu l'espai de disc i els permisos i, després, inicieu una sessió nova per reprendre l'enregistrament. Consulteu el registre de depuració per obtenir-ne més informació.",
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.':
    "L'enregistrament de la sessió s'ha aturat després d'un error d'escriptura. Els missatges nous de la sessió afectada no es desaran. Comproveu l'espai de disc i els permisos i, després, executeu `/clear` per iniciar una sessió nova que es pugui enregistrar. Consulteu el registre de depuració per obtenir-ne més informació.",

  // ============================================================================
  // Gestor d'extensions (pestanyes Instal·lades / Descobreix / Fonts)
  // ============================================================================
  'Cannot disable an extension-provided MCP server here.':
    'Aquí no es pot desactivar un MCP server proporcionat per una extensió.',
  'Cleared authentication for "{{name}}".':
    "S'ha esborrat l'autenticació de «{{name}}».",
  'MCP "{{name}}" disabled for all projects.':
    'MCP «{{name}}» desactivat per a tots els projectes.',
  'Enable extension "{{name}}" to manage this MCP server.':
    "Activeu l'extensió «{{name}}» per gestionar aquest MCP server.",
  'Extension-provided MCP servers cannot be favorited.':
    'No es poden marcar com a preferits els MCP servers proporcionats per una extensió.',
  'User level': "Nivell d'usuari",
  'Project level': 'Nivell de projecte',
  'Clipboard text exceeds the {{limit}} MiB limit. Try pasting less text.':
    'El text del porta-retalls supera el límit de {{limit}} MiB. Proveu d’enganxar menys text.',
  'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.':
    "L'enganxament d'imatges del porta-retalls no està disponible perquè no s'ha pogut carregar el mòdul natiu del porta-retalls. Reinstal·leu Qwen Code o useu el mètode d'instal·lació per npm.",
  ' · {{marketplace}} (Tab to clear)': ' · {{marketplace}} (Tab per netejar)',
  '"{{name}}" {{state}}.': '«{{name}}» {{state}}.',
  '(Tab / ←→ to switch)': '(Tab / ←→ per canviar)',
  '+ Add new marketplace': '+ Afegeix un mercat nou',
  '+ Install a new extension': '+ Instal·la una extensió nova',
  Actions: 'Accions',
  'Add Marketplace': 'Afegeix un mercat',
  'Add a marketplace in the Sources tab to discover extensions.':
    'Afegiu un mercat a la pestanya Fonts per descobrir extensions.',
  'Add new': 'Afegeix un element nou',
  'Add to Favorites': 'Afegeix als preferits',
  'Added "{{name}}" to favorites.': "S'ha afegit «{{name}}» als preferits.",
  'Added marketplace "{{name}}".': "S'ha afegit el mercat «{{name}}».",
  'Adding...': 'Afegint...',
  'Back to extension list': "Torna a la llista d'extensions",
  'Browse extensions ({{count}})': 'Explora les extensions ({{count}})',
  'By: {{a}}': 'Per: {{a}}',
  'Change scope': "Canvia l'àmbit",
  'Change scope for "{{name}}":': "Canvia l'àmbit de «{{name}}»:",
  'Changing scope...': "Canviant l'àmbit...",
  'Uninstalling "{{name}}"...': 'Desinstal·lant «{{name}}»...',
  'Update available for "{{name}}".':
    'Hi ha una actualització disponible per a «{{name}}».',
  '"{{name}}" is already up to date.': '«{{name}}» ja està al dia.',
  'Checking "{{name}}" for updates...':
    'Comprovant actualitzacions per a «{{name}}»...',
  '"{{name}}" does not support update checks.':
    "«{{name}}» no admet la comprovació d'actualitzacions.",
  '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).':
    "No es poden comprovar actualitzacions per a «{{name}}» (els connectors del mercat de Claude s'actualitzen reinstal·lant-los).",
  'Failed to check "{{name}}" for updates.':
    "No s'han pogut comprovar les actualitzacions de «{{name}}».",
  'Claude plugin marketplace': 'Mercat de connectors de Claude',
  Commands: 'Ordres',
  'Components:': 'Components:',
  'Mod:': 'Mod:',
  'not running: {{reason}}': "no s'executa: {{reason}}",
  'Skipped:': 'Omesos:',
  'hooks for {{events}}': 'hooks de {{events}}',
  'Failures:': 'Errors:',
  '{{count}} in this session, last: {{failure}}':
    "{{count}} en aquesta sessió, l'últim: {{failure}}",
  'another Mod was disabled or removed; restart to run the rest':
    "s'ha desactivat o eliminat un altre Mod; reinicia per executar la resta",
  'Could not load this marketplace.': "No s'ha pogut carregar aquest mercat.",
  'Current: {{scope}}': 'Actual: {{scope}}',
  Disabled: 'Desactivat',
  Discover: 'Descobrir',
  'Disabling "{{name}}"...': 'Desactivant «{{name}}»...',
  'Disabling MCP "{{name}}"...': 'Desactivant MCP «{{name}}»...',
  'Discover extensions': 'Descobrir extensions',
  'Discovering extensions...': 'Descobrint extensions...',
  'Enabling "{{name}}"...': 'Activant «{{name}}»...',
  'Enabling MCP "{{name}}"...': 'Activant MCP «{{name}}»...',
  'Enter extension source:': "Introduïu la font de l'extensió:",
  'Enter marketplace source (Claude format):':
    'Introduïu la font del mercat (format Claude):',
  'Examples:': 'Exemples:',
  'Extension details': "Detalls de l'extensió",
  'Extension v{{version}}': 'Extensió v{{version}}',
  'Extensions are not available in this environment.':
    'Les extensions no estan disponibles en aquest entorn.',
  'Failed to open {{url}}': "No s'ha pogut obrir {{url}}",
  Favorites: 'Preferits',
  'Global (User Scope)': "Global (àmbit d'usuari)",
  'Install Extension': "Instal·la l'extensió",
  'Install for the current workspace (project scope)':
    "Instal·la per a l'espai de treball actual (àmbit del projecte)",
  'Install for you (user scope)': "Instal·la per a vós (àmbit d'usuari)",
  'Install {{count}} extension(s) to which scope?':
    'En quin àmbit voleu instal·lar {{count}} extensió/ns?',
  Installed: 'Instal·lades',
  'Installed extension "{{name}}".': "S'ha instal·lat l'extensió «{{name}}».",
  'Installed extensions ({{count}}):': 'Extensions instal·lades ({{count}}):',
  'Installed {{count}} extension(s).':
    "S'han instal·lat {{count}} extensió/ns.",
  '{{name}}: installed, but the scope rollback failed — it may be disabled at all scopes; re-enable it from the Installed tab.':
    "{{name}}: instal·lada, però la restauració de l'àmbit ha fallat — pot estar desactivada a tots els àmbits; reactiveu-la des de la pestanya Instal·lades.",
  'Could not change scope, and the rollback also failed — "{{name}}" may be disabled at all scopes. Re-enable it from the Installed tab. ({{error}})':
    "No s'ha pogut canviar l'àmbit i la restauració també ha fallat — «{{name}}» pot estar desactivada a tots els àmbits. Reactiveu-la des de la pestanya Instal·lades. ({{error}})",
  'Installed {{ok}}, failed {{fail}}: {{detail}}':
    'Instal·lades {{ok}}, fallides {{fail}}: {{detail}}',
  'Installing...': 'Instal·lant...',
  'Last updated: {{date}}': 'Darrera actualització: {{date}}',
  MCP: 'MCP',
  'MCP "{{name}}" {{state}}.': 'MCP «{{name}}» {{state}}.',
  'MCP servers': 'MCP servers',
  'Mark for Update': 'Marca per actualitzar',
  Marketplaces: 'Mercats',
  'No extensions discovered.': "No s'ha descobert cap extensió.",
  'No extensions match your search.':
    'Cap extensió coincideix amb la vostra cerca.',
  'No extensions or marketplaces added yet.':
    "Encara no s'ha afegit cap extensió ni mercat.",
  'No homepage available.': 'No hi ha pàgina principal disponible.',
  'No installable extensions selected.':
    "No s'ha seleccionat cap extensió instal·lable.",
  'No plugins or MCP servers installed.':
    'No hi ha connectors ni MCP servers instal·lats.',
  None: 'Cap',
  'Note: Uninstall permanently removes this extension.':
    'Nota: En desinstal·lar-la, s’eliminarà aquesta extensió permanentment.',
  'Open homepage': 'Obre la pàgina principal',
  'Project (Workspace)': 'Projecte (espai de treball)',
  'Refreshed {{count}} extension(s).': "S'han refrescat {{count}} extensió/ns.",
  'Remove from Favorites': 'Treu dels preferits',
  'Remove marketplace': 'Treu el mercat',
  'Remove marketplace "{{name}}"?': 'Voleu treure el mercat «{{name}}»?',
  'Removed "{{name}}" from favorites.': "S'ha tret «{{name}}» dels preferits.",
  'Removed marketplace "{{name}}".': "S'ha tret el mercat «{{name}}».",
  'Scope:': 'Àmbit:',
  'Set "{{name}}" scope to {{scope}}.':
    "S'ha establert l'àmbit de «{{name}}» a {{scope}}.",
  Sources: 'Fonts',
  'Type to search · Space to toggle · Enter to view · Ctrl+R refresh · Esc to go back':
    'Escriviu per cercar · Espai per commutar · Return per veure · Ctrl+R per refrescar · Esc per tornar',
  Uninstall: 'Desinstal·la',
  'Uninstalled "{{name}}".': "S'ha desinstal·lat «{{name}}».",
  'Update Now': 'Actualitza ara',
  'Update marketplace': 'Actualitza el mercat',
  'Update marketplace (last updated {{date}})':
    'Actualitza el mercat (darrera actualització {{date}})',
  'Could not update marketplace "{{name}}".':
    "No s'ha pogut actualitzar el mercat «{{name}}».",
  'Updated "{{name}}".': "S'ha actualitzat «{{name}}».",
  'Updated marketplace "{{name}}".': "S'ha actualitzat el mercat «{{name}}».",
  'Use the Discover tab to find and install plugins.':
    'Useu la pestanya Descobrir per trobar i instal·lar connectors.',
  'Version: {{v}}': 'Versió: {{v}}',
  'Will install:': 'Instal·larà:',
  'Would open: {{url}}': 'Obriria: {{url}}',
  'Y/Enter to confirm · N/Esc to cancel':
    'Y/Return per confirmar · N/Esc per cancel·lar',
  'Press R to retry · Esc to go back':
    'Premeu R per tornar-ho a provar · Esc per tornar',
  'Enter to select · R refresh · Esc to go back':
    'Return per seleccionar · R per refrescar · Esc per tornar',
  'from {{marketplace}}': 'de {{marketplace}}',
  installed: 'instal·lada',
  '{{count}} Agents': '{{count}} agents',
  '{{count}} Workflows': '{{count}} workflows',
  '{{count}} Commands': '{{count}} ordres',
  '{{count}} MCP': '{{count}} MCP',
  '{{count}} Skills': '{{count}} habilitats',
  '{{count}} available extensions': '{{count}} extensions disponibles',
  '↑ more above': '↑ més amunt',
  '↑↓ navigate · Enter open · d remove marketplace · Esc close':
    '↑↓ navegar · Return per obrir · d treure el mercat · Esc per tancar',
  '↑↓ navigate · Enter select · Esc close':
    '↑↓ navegar · Return per seleccionar · Esc per tancar',
  '↑↓ navigate · Enter select · d remove marketplace · Esc close':
    '↑↓ navegar · Return per seleccionar · d treure el mercat · Esc per tancar',
  '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close':
    '↑↓ navegar · Espai per activar/desactivar · f preferit · Return per veure els detalls · Esc per tancar',
  '↓ more below': '↓ més avall',
  '⚠ Make sure you trust an extension before installing, updating, or using it. We cannot verify what MCP servers, files, or other software an extension includes, or that it works as intended. See the extension homepage for more information.':
    "⚠ Assegureu-vos que confieu en una extensió abans d'instal·lar-la, actualitzar-la o usar-la. No podem verificar quins MCP servers, fitxers o altres programaris inclou una extensió, ni que funcioni tal com es pretén. Consulteu la pàgina principal de l'extensió per a més informació.",

  // ============================================================================
  // Noms d'eines (toolDisplayName.*)
  // ============================================================================
  'toolDisplayName.Edit': 'Edita',
  'toolDisplayName.WriteFile': 'Escriu fitxer',
  'toolDisplayName.ReadFile': 'Llegeix fitxer',
  'toolDisplayName.Grep': 'Grep',
  'toolDisplayName.Glob': 'Glob',
  'toolDisplayName.Shell': 'Executa ordre',
  'toolDisplayName.Shell Command': 'Ordre de shell',
  'toolDisplayName.TodoList': 'Llista de tasques',
  'toolDisplayName.SaveMemory': 'Desa a la memòria',
  'toolDisplayName.Agent': 'Agent',
  'toolDisplayName.Artifact': 'Artefacte',
  'toolDisplayName.RecordArtifact': "Enregistra l'artefacte",
  'toolDisplayName.ReportFindings': 'Informa de les troballes',
  'toolDisplayName.Skill': 'Habilitat',
  'toolDisplayName.EnterPlanMode': 'Entra al mode de planificació',
  'toolDisplayName.ExitPlanMode': 'Surt del mode de planificació',
  'toolDisplayName.WebFetch': 'Descàrrega web',
  'toolDisplayName.WebSearch': 'Cerca web',
  'toolDisplayName.ListFiles': 'Llista fitxers',
  'toolDisplayName.Lsp': 'LSP',
  'toolDisplayName.AskUserQuestion': "Pregunta a l'usuari",
  'toolDisplayName.CronCreate': 'Crea tasca programada',
  'toolDisplayName.CronList': 'Llista tasques programades',
  'toolDisplayName.CronDelete': 'Suprimeix tasca programada',
  'toolDisplayName.AutofixPr': 'Autocorrecció de PR',
  'toolDisplayName.LoopWakeup': 'Desperta el bucle',
  'toolDisplayName.CreateSubSession': 'Crea subsessió',
  'toolDisplayName.ListSubSessions': 'Llista les subsessions',
  'toolDisplayName.WaitSubSessions': 'Espera les subsessions',
  'toolDisplayName.ListAgents': "Llista d'agents",
  'toolDisplayName.TaskCreate': 'Crea tasca',
  'toolDisplayName.TaskUpdate': 'Actualitza tasca',
  'toolDisplayName.TaskList': 'Llista tasques',
  'toolDisplayName.TaskStop': 'Atura tasca',
  'toolDisplayName.TeamCreate': 'Crea equip',
  'toolDisplayName.TeamDelete': 'Suprimeix equip',
  'toolDisplayName.TeamPlanApproval': "Aprovació del pla d'equip",
  'toolDisplayName.RequestShutdown': "Sol·licita l'aturada",
  'toolDisplayName.SendMessage': 'Envia missatge',
  'toolDisplayName.StructuredOutput': 'Sortida estructurada',
  'toolDisplayName.Monitor': 'Monitor',
  'toolDisplayName.NotebookEdit': 'Edita notebook',
  'toolDisplayName.ToolSearch': "Cerca d'eines",
  'toolDisplayName.ToolCall': "Crida d'eina",
  'toolDisplayName.EnterWorktree': "Entra a l'arbre de treball",
  'toolDisplayName.ExitWorktree': "Surt de l'arbre de treball",
  'toolDisplayName.Workflow': 'Flux de treball',
  'toolDisplayName.ReadMcpResource': 'Llegeix recurs MCP',
  'toolDisplayName.McpEvents': 'Consulta esdeveniments MCP',
  'toolDisplayName.SubscribeMcpEvent': 'Subscriu-te a un esdeveniment MCP',
  'toolDisplayName.GetContextRemaining': 'Consulta el context restant',

  // ============================================================================
  // Ordres noves i noves cadenes
  // ============================================================================
  'show paths for current session files and logs':
    'mostra els camins dels fitxers i registres de la sessió actual',
  'Move this session to a new working directory':
    'Mou aquesta sessió a un directori de treball nou',
  'Fast context compression without AI. Strips old tool outputs and thinking parts.':
    "Compressió ràpida del context sense IA. Elimina sortides d'eines antigues i parts de pensament.",
  'Copy to clipboard: reply, code (by lang), LaTeX, or Mermaid. N = Nth-latest message, index = block number':
    'Copia al porta-retalls: resposta, codi (per llenguatge), LaTeX o Mermaid. N = N-èsim missatge més recent, índex = número de bloc',
  'Show working-tree change stats versus HEAD':
    "Mostra les estadístiques de canvis de l'arbre de treball respecte a HEAD",
  'Could not determine current working directory.':
    "No s'ha pogut determinar el directori de treball actual.",
  'Failed to compute git diff stats':
    "No s'han pogut calcular les estadístiques del diff de git",
  'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.':
    'No hi ha diff disponible. O bé no és un repositori git, falta HEAD, o hi ha un merge/rebase/cherry-pick/revert en curs.',
  'Clean working tree — no changes against HEAD.':
    "L'arbre de treball és net — cap canvi respecte a HEAD.",
  '{{count}} file changed, +{{added}} / -{{removed}}':
    '{{count}} fitxer canviat, +{{added}} / -{{removed}}',
  '{{count}} files changed, +{{added}} / -{{removed}}':
    '{{count}} fitxers canviats, +{{added}} / -{{removed}}',
  '{{count}} file changed': '{{count}} fitxer canviat',
  '{{count}} files changed': '{{count}} fitxers canviats',
  '…and {{hidden}} more (showing first {{shown}})':
    '…i {{hidden}} més (es mostren els primers {{shown}})',
  '(binary)': '(binari)',
  '(binary, new)': '(binari, nou)',
  '(new)': '(nou)',
  '(new, partial)': '(nou, parcial)',
  '(deleted)': '(suprimit)',
  '(binary, deleted)': '(binari, suprimit)',
  'Create a reusable skill from a knowledge source (file, URL, conversation, or text).':
    "Crea una habilitat reutilitzable a partir d'una font de coneixement (fitxer, URL, conversa o text).",
  'Show skill-specific usage statistics.':
    "Mostra estadístiques d'ús específiques de l'habilitat.",
  'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).':
    "L'àmbit on instal·lar l'extensió: «user» (global, per defecte) o «project» (només l'espai de treball actual).",
  'Extension "{{name}}" installed successfully and enabled for the current workspace.':
    "L'extensió «{{name}}» s'ha instal·lat correctament i està activada per a l'espai de treball actual.",
  'Marketplace "{{name}}" not found.': "No s'ha trobat el mercat «{{name}}».",
  'No marketplace sources added yet.':
    "Encara no s'ha afegit cap font de mercat.",
  'No marketplaces added yet.': "Encara no s'ha afegit cap mercat.",
  'Adds a marketplace source (Claude format).':
    'Afegeix una font de mercat (format Claude).',
  'The marketplace source to add: owner/repo (GitHub), a git or https URL, or a local path.':
    'La font del mercat a afegir: propietari/repo (GitHub), una URL git o https, o un camí local.',
  'Removes a marketplace source.': 'Treu una font de mercat.',
  'The name of the marketplace to remove.': 'El nom del mercat a treure.',
  'Lists configured marketplace sources.':
    'Llista les fonts de mercat configurades.',
  'Re-fetches a marketplace source and its plugin listing.':
    'Torna a descarregar una font de mercat i la seva llista de connectors.',
  'The name of the marketplace to update.': 'El nom del mercat a actualitzar.',
  'Manage marketplace sources for discovering extensions.':
    'Gestiona les fonts de mercat per descobrir extensions.',
  'You need at least one command before continuing.':
    'Cal com a mínim una ordre abans de continuar.',
  '--registry is only applicable for npm extensions.':
    "--registry només s'aplica a extensions npm.",
  'Custom npm registry URL (only for npm extensions).':
    'URL de registre npm personalitzat (només per a extensions npm).',
  '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).':
    "--ref no s'aplica a extensions npm. Useu el sufix @versió (p. ex. @scope/paquet@1.2.0).",
  'Installs an extension from a git repository URL, local path, scoped npm package (@scope/name), or claude marketplace (marketplace-url:plugin-name).':
    "Instal·la una extensió des d'una URL de repositori git, un camí local, un paquet npm amb àmbit (@scope/nom) o del mercat de Claude (marketplace-url:nom-del-connector).",
  Description: 'Descripció',
  'Delete Session': 'Suprimir sessió',
  'List installed extensions': 'Llistar les extensions instal·lades',
  'When a new todo item is created': 'Quan es crea una tasca nova',
  'When a todo item is marked as completed':
    'Quan una tasca es marca com a completada',
  'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    "L'entrada de l'ordre és un JSON amb todo_id, todo_content, todo_status, all_todos i phase. En validació, retorna un JSON amb decision (allow/block/deny) i reason. A postWrite, block/deny s'ignora.",
  'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    "L'entrada de l'ordre és un JSON amb todo_id, todo_content, previous_status, all_todos i phase. En validació, retorna un JSON amb decision (allow/block/deny) i reason. A postWrite, block/deny s'ignora.",
  'allow todo creation': 'permet crear la tasca',
  'block todo creation and show reason to model':
    'bloqueja la creació de la tasca i mostra el motiu al model',
  'allow todo completion': 'permet completar la tasca',
  'block todo completion and show reason to model':
    'bloqueja la finalització de la tasca i mostra el motiu al model',
  'the background agent could not be started.':
    "no s'ha pogut iniciar l'agent en segon pla.",
  'Import MCP servers from Claude configs':
    'Importar MCP servers de les configuracions de Claude',
  'View resources': 'Veure recursos',
  resource: 'recurs',
  resources: 'recursos',
  'needs authentication': 'necessita autenticació',
  'No resources available for this server.':
    'No hi ha recursos disponibles per a aquest servidor.',
  'Resources for {{serverName}}': 'Recursos de {{serverName}}',
  'No resource selected': 'Cap recurs seleccionat',
  'Resource Detail': 'Detall del recurs',
  'URI:': 'URI:',
  'MIME Type:': 'Tipus MIME:',
  'Size:': 'Mida:',
  '{{count}} bytes': '{{count}} bytes',
  'Reference in chat': 'Referenciar al xat',
  'MCP server': 'MCP server',
  'MCP resource server': 'Servidor de recursos MCP',

  // ============================================================================
  // Model, veu, visió
  // ============================================================================
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, [model-id] to switch immediately).':
    'Canvia el model per a aquesta sessió (--fast per al model de suggeriments, --voice per al model de transcripció de veu, [model-id] per canviar immediatament).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    "Canvia el model per a aquesta sessió (--fast per al model de suggeriments, --voice per al model de transcripció de veu, --vision per al model pont de visió, --project per persistir a la configuració del projecte, --global per persistir a la configuració d'usuari, [model-id] per canviar immediatament, o [model-id] [prompt] per executar un únic prompt en un altre model; el prompt en línia s'envia literalment sense expansió de @fitxer).",
  "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.":
    "La sobreescriptura d'un únic ús en línia no s'admet en aquest mode — executeu primer '/model {{model}}' i, després, envieu el vostre prompt.",
  "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.":
    "La sobreescriptura d'un únic ús en línia no pot canviar de proveïdor. «{{model}}» pertany a un proveïdor diferent — executeu primer '/model {{model}}' i, després, envieu el vostre prompt.",
  "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.":
    "⚠ «{{model}}» no és un model conegut amb suport d'imatges; el pont de visió pot fallar amb les imatges.",
  'Toggle voice dictation input': 'Activar/desactivar el dictat de veu',
  'Set the model for voice transcription':
    'Establir el model per a la transcripció de veu',
  'Set the image-capable model used to transcribe images for a text-only main model':
    "Establir el model amb suport d'imatges usat per transcriure imatges per a un model principal només de text",
  'Persist the model selection to the project settings (workspace scope)':
    "Persistir la selecció de model a la configuració del projecte (àmbit de l'espai de treball)",
  'Persist the model selection to the user settings (global scope)':
    "Persistir la selecció de model a la configuració d'usuari (àmbit global)",
  'Select Fast Model': 'Selecciona el model ràpid',
  'Select Vision Model': 'Seleccionar el model de visió',
  'Select Voice Model': 'Seleccionar el model de veu',
  'Vision Model': 'Model de visió',
  'Voice Model': 'Model de veu',
  'Selected voice model is unavailable.':
    'El model de veu seleccionat no està disponible.',
  "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.":
    "El model de veu «{{model}}» està configurat més d'una vegada. Elimineu els identificadors de model duplicats abans de seleccionar-lo per a la transcripció de veu.",
  'Voice dictation: {{status}} (mode: {{mode}}, {{modelText}}).':
    'Dictat de veu: {{status}} (mode: {{mode}}, {{modelText}}).',
  'model: {{voiceModel}}': 'model: {{voiceModel}}',
  'no voice model selected': 'cap model de veu seleccionat',
  'Voice dictation disabled.': 'Dictat de veu desactivat.',
  'Usage: /voice [hold|tap|off|status]': 'Ús: /voice [hold|tap|off|status]',
  'No voice model selected. Run /model --voice to choose one before enabling voice dictation.':
    "Cap model de veu seleccionat. Executeu /model --voice per triar-ne un abans d'activar el dictat de veu.",
  'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using {{voiceModel}}.':
    'Dictat de veu activat (mode toc). Toqueu Espai amb un prompt buit per començar, toqueu de nou o feu una pausa per aturar i enviar, usant {{voiceModel}}.',
  'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with {{voiceModel}}.':
    'Dictat de veu activat (mode manteniment). Mantingueu premut Espai amb un prompt buit per dictar amb {{voiceModel}}.',
  'No models are configured.': 'No hi ha cap model configurat.',
  'Configured models: {{models}}.': 'Models configurats: {{models}}.',
  'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.':
    'Configureu un identificador de model únic a settings.modelProviders o executeu /model --voice per seleccionar un model disponible.',
  "Voice model '{{modelName}}' is not configured.":
    'El model de veu «{{modelName}}» no està configurat.',
  "Voice model '{{modelName}}' cannot be used for transcription.":
    'El model de veu «{{modelName}}» no es pot usar per a la transcripció.',
  "Voice model '{{modelName}}' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.":
    'El model de veu «{{modelName}}» no es pot usar per a la transcripció. Configureu un model compatible amb OpenAI amb baseUrl a settings.modelProviders.',
  'Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.':
    'Configureu un model compatible amb OpenAI amb baseUrl a settings.modelProviders.',
  'Microphone access is denied. Enable it for your terminal in System Settings → Privacy & Security → Microphone, then restart voice dictation.':
    "L'accés al micròfon està denegat. Activeu-lo per al vostre terminal a Configuració del sistema → Privadesa i seguretat → Micròfon, després reinicieu el dictat de veu.",
  'Voice dictation is not supported on {{platform}}.':
    'El dictat de veu no està suportat a {{platform}}.',
  'Voice dictation needs microphone access, which is unavailable in this WSL session. Use WSLg/PulseAudio, or run Qwen Code on a host with a microphone.':
    'El dictat de veu necessita accés al micròfon, que no està disponible en aquesta sessió WSL. Useu WSLg/PulseAudio o executeu Qwen Code en un amfitrió amb micròfon.',
  'Voice dictation needs microphone access. macOS will ask the first time you record — approve it, then start again. Your first recording may be empty while the dialog is open.':
    'El dictat de veu necessita accés al micròfon. macOS ho preguntarà la primera vegada que enregistreu — aproveu-ho i, després, torneu a començar. El primer enregistrament pot estar buit mentre el diàleg estigui obert.',
  'Voice: recording': 'Veu: enregistrant',
  'Voice: transcribing': 'Veu: transcrivint',
  'Voice: refining': 'Veu: refinant',
  'listening…': 'escoltant…',
  'transcribing…': 'transcrivint…',
  'refining…': 'refinant…',

  // ============================================================================
  // Plans i subscripcions
  // ============================================================================
  'For teams · Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    "Per a equips · De pagament · Fins a 6.000 sol·licituds/5 h · Tots els models del Coding Plan d'Alibaba Cloud",
  'For individual developers · Pay per model call · 5-hour/weekly quotas':
    'Per a desenvolupadors individuals · Pagament per crida al model · Quotes de 5 h/setmanals',
  Subscribe: 'Subscriure',
  'Paid subscription plans from Alibaba Cloud ModelStudio':
    "Plans de subscripció de pagament d'Alibaba Cloud ModelStudio",
  'Select Subscription Plan': 'Seleccionar el pla de subscripció',
  'Alibaba Cloud Token Plan': "Token Plan d'Alibaba Cloud",
  'Pay-as-you-go tokens · Configure ModelStudio standard API key':
    'Tokens de pagament per ús · Configura la clau API estàndard de ModelStudio',
  'For individuals · Pay-as-you-go tokens · Dedicated Token Plan endpoint':
    'Per a particulars · Tokens de pagament per ús · Endpoint dedicat de Token Plan',
  'For teams/companies · Credits deducted by token usage · Dedicated API key and base URL':
    "Per a equips/empreses · Crèdits descomptats per l'ús de tokens · Clau API i URL base dedicades",
  'Token Plan documentation': 'Documentació del Token Plan',
  ' (this project)': ' (aquest projecte)',
  ' (global)': ' (global)',
  'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.':
    'Model de veu actual: {{voiceModel}}\nUseu «/model --voice <model-id>» per establir el model de veu.',
  'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.':
    'Model de visió actual: {{visionModel}}\nUseu «/model --vision <model-id>» per establir el model pont de visió.',
  "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.":
    "El model de veu «{{modelName}}» és ambigu. Configureu un identificador de model únic abans d'usar /model --voice.",

  // ============================================================================
  // Cua de missatges i sessions
  // ============================================================================
  'Ctrl+Q to queue · ↑ to edit queued messages':
    'Ctrl+Q per posar a la cua · ↑ per editar els missatges en cua',
  'Enter to steer · Ctrl+Q to queue':
    'Return per redirigir · Ctrl+Q per posar a la cua',
  '{{count}} queued': '{{count}} a la cua',
  'Queue message for the next turn':
    'Posar el missatge a la cua per al torn següent',
  '{{count}} session': '{{count}} sessió',
  '{{count}} sessions': '{{count}} sessions',
  '{{count}} topic': '{{count}} tema',
  '{{count}} topics': '{{count}} temes',
  '{{count}} tokens': '{{count}} tokens',
  '{{count}} tool call': '{{count}} crida a eina',
  '{{count}} tool calls': '{{count}} crides a eines',
  '{{count}} event': '{{count}} esdeveniment',
  '{{count}} events': '{{count}} esdeveniments',
  '{{count}} dropped': '{{count}} descartats',
  'pid {{pid}}': 'pid {{pid}}',
  'exit {{exitCode}}': 'sortida {{exitCode}}',
  'Sessions reviewing': 'Sessions en revisió',
  Progress: 'Progrés',
  'Resume blocked': 'Represa bloquejada',
  'Working dir': 'Directori de treball',
  'Output file': 'Fitxer de sortida',
  'Topics touched ({{count}})': 'Temes tocats ({{count}})',
  '{{count}} more': '{{count}} més',
  'to queue for the next turn': 'per posar a la cua per al torn següent',

  // ============================================================================
  // Token Plan / Coding Plan
  // ============================================================================
  'You can get your Token Plan API key here':
    'Podeu obtenir la vostra clau API del Token Plan aquí',
  'API key is stored in settings.env. You can migrate it to a .env file for better security.':
    'La clau API es desa a settings.env. Podeu migrar-la a un fitxer .env per a més seguretat.',
  'New model configurations are available for Alibaba Cloud Coding Plan. Update now?':
    "Hi ha configuracions de model noves disponibles per al Coding Plan d'Alibaba Cloud. Voleu actualitzar ara?",
  'Coding Plan configuration updated successfully. New models are now available.':
    "La configuració del Coding Plan s'ha actualitzat correctament. Ja hi ha models nous disponibles.",
  'Coding Plan API key not found. Please re-authenticate with Coding Plan.':
    "No s'ha trobat la clau API del Coding Plan. Torneu-vos a autenticar amb el Coding Plan.",
  'Enter Token Plan API Key': 'Introduïu la clau API del Token Plan',

  // ============================================================================
  // /config — obtenció/definició de paràmetres
  // ============================================================================
  'Get or set any setting by dot-path key':
    'Obté o estableix qualsevol paràmetre per clau amb notació per punts',
  'Invalid boolean value: "{{value}}". Use "true" or "false".':
    'Valor booleà no vàlid: «{{value}}». Useu «true» o «false».',
  'Cannot toggle a number setting. Provide a value: key=<number>.':
    'No es pot commutar un paràmetre numèric. Doneu un valor: clau=<número>.',
  'Invalid number value: "{{value}}".': 'Valor numèric no vàlid: «{{value}}».',
  'Cannot toggle a string setting. Provide a value: key=<value>.':
    'No es pot commutar un paràmetre de cadena. Doneu un valor: clau=<valor>.',
  'Cannot toggle an enum setting. Provide one of: {{options}}.':
    "No es pot commutar un paràmetre d'enumeració. Doneu-ne un de: {{options}}.",
  'Invalid enum value: "{{value}}". Valid values: {{options}}.':
    "Valor d'enumeració no vàlid: «{{value}}». Valors vàlids: {{options}}.",
  'Setting "{{type}}" type cannot be set via /config. Edit settings.json directly.':
    'El tipus de paràmetre «{{type}}» no es pot definir mitjançant /config. Editeu settings.json directament.',
  'Unsupported setting type: "{{type}}".':
    'Tipus de paràmetre no admès: «{{type}}».',
  'Available settings:': 'Paràmetres disponibles:',
  'Unknown setting key: "{{key}}". Did you mean "{{suggestion}}"?':
    'Clau de paràmetre desconeguda: «{{key}}». Volíeu dir «{{suggestion}}»?',
  'Unknown setting key: "{{key}}".':
    'Clau de paràmetre desconeguda: «{{key}}».',
  'Failed to set "{{key}}": {{error}}':
    "No s'ha pogut establir «{{key}}»: {{error}}",
  'Set {{key}} = {{value}}': 'Establert {{key}} = {{value}}',
  '(This setting requires a restart to take effect.)':
    '(Aquest paràmetre requereix reiniciar per aplicar-se.)',
  '(Security-sensitive setting — verify you are not exposing credentials.)':
    '(Paràmetre sensible per a la seguretat — verifiqueu que no exposeu credencials.)',
  'Setting tools.approvalMode to "yolo" is blocked via /config for security reasons. Edit settings.json directly if you understand the risks.':
    'Establir tools.approvalMode a «yolo» està bloquejat via /config per motius de seguretat. Editeu settings.json directament si enteneu els riscos.',
  '(empty)': '(buit)',

  // ============================================================================
  // Ordres diverses
  // ============================================================================
  'Show current process memory diagnostics':
    'Mostra els diagnòstics de memòria del procés actual',
  'Record a CPU profile for Chrome DevTools analysis':
    'Enregistra un perfil de CPU per analitzar-lo amb Chrome DevTools',
  'Roll back a standalone update to the previous version':
    'Reverteix una actualització autònoma a la versió anterior',
  'Rollback is not available in ACP mode.':
    'La reversió no està disponible en mode ACP.',
  'Rollback is only available for standalone installations.':
    'La reversió només està disponible per a instal·lacions autònomes.',
  'Rollback successful. Restart your terminal to use the previous version.':
    'Reversió correcta. Reinicieu el terminal per usar la versió anterior.',
  'Rollback failed:': 'La reversió ha fallat:',
  'Rollback on Windows requires manual intervention. Rename qwen-code.old to qwen-code in your installation directory.':
    "La reversió a Windows requereix intervenció manual. Reanomeneu qwen-code.old a qwen-code dins del directori d'instal·lació.",
  'No compression needed.': 'No cal compressió.',

  // ============================================================================
  // Estadístiques de sessió
  // ============================================================================
  'Session duration: {{duration}}': 'Durada de la sessió: {{duration}}',
  'Prompts: {{count}}': 'Prompts: {{count}}',
  'API requests: {{count}}': 'Sol·licituds a la API: {{count}}',
  'Tokens — prompt: {{prompt}}, output: {{output}}':
    'Tokens — prompt: {{prompt}}, sortida: {{output}}',
  'Tool calls: {{total}} ({{success}} ok, {{fail}} fail)':
    'Crides a eines: {{total}} ({{success}} correctes, {{fail}} fallides)',
  'Files: +{{added}} / -{{removed}} lines':
    'Fitxers: +{{added}} / -{{removed}} línies',
  prompt: 'prompt',
  output: 'sortida',
  cached: 'a la memòria cau',
  'Estimated cost: ${{cost}}': 'Cost estimat: {{cost}} $',
  'No model usage data yet.': "Encara no hi ha dades d'ús del model.",
  'No tool usage data yet.': "Encara no hi ha dades d'ús d'eines.",
  'N/A': 'N/D',
  days: 'dies',
  'Tool calls': 'Crides a eines',
  'Code changes': 'Canvis de codi',
  Name: 'Nom',
  '↑ tabs · r to cycle dates · esc to close':
    '↑ pestanyes · r per canviar de data · esc per tancar',
  Cost: 'Cost',
  Session: 'Sessió',
  'Failed to load stats. Press r to retry.':
    "No s'han pogut carregar les estadístiques. Premeu r per tornar-ho a provar.",
  '⚠️ History gap: earlier conversation was lost before this point (storage interruption) and could not be recovered.':
    "⚠️ Buit a l'historial: la conversa anterior s'ha perdut abans d'aquest punt (interrupció d'emmagatzematge) i no s'ha pogut recuperar.",

  // ============================================================================
  // Tasques programades (cron)
  // ============================================================================
  'Precondition check': 'Comprovació de precondicions',
  'Precondition not met — this scheduled run was skipped.':
    "La precondició no s'ha complert — aquesta execució programada s'ha omès.",
  'The precondition check was cancelled — this scheduled run was skipped.':
    "La comprovació de la precondició s'ha cancel·lat — aquesta execució programada s'ha omès.",
  'The precondition check was interrupted — this scheduled run was skipped.':
    "La comprovació de la precondició s'ha interromput — aquesta execució programada s'ha omès.",
  'The precondition check failed — this scheduled run was skipped.':
    "La comprovació de la precondició ha fallat — aquesta execució programada s'ha omès.",
  'Running this scheduled task in a new session: {{link}}':
    'Executant aquesta tasca programada en una sessió nova: {{link}}',
  'This scheduled run could not be started: {{error}}':
    "Aquesta execució programada no s'ha pogut iniciar: {{error}}",

  // ==========================================================================
  // Auto-skill curator (/curator command)
  // ==========================================================================
  'Maintain project auto-skills based on recent use.':
    "Gestiona les habilitats automàtiques del projecte segons l'ús recent.",
  'Show project auto-skill lifecycle status.':
    'Mostra l’estat del cicle de vida de les habilitats automàtiques del projecte.',
  'Run project auto-skill lifecycle maintenance.':
    'Executa el manteniment del cicle de vida de les habilitats automàtiques del projecte.',
  'Restore an archived project auto-skill.':
    'Restaura una habilitat automàtica del projecte arxivada.',
  'Auto-skill curator': "Gestor d'habilitats automàtiques",
  'Last run: {{time}}': 'Última execució: {{time}}',
  'Active: {{count}}': 'Actives: {{count}}',
  'Stale: {{count}}': 'Obsoletes: {{count}}',
  'Archived: {{count}}': 'Arxivades: {{count}}',
  'Stale skills:': 'Habilitats obsoletes:',
  'Pinned skills:': 'Habilitats fixades:',
  'Archived skills:': 'Habilitats arxivades:',
  'Dry run complete.': 'Simulació completada.',
  'Curator run complete.': 'Execució del gestor completada.',
  'Checked: {{count}}': 'Comprovades: {{count}}',
  'First observed: {{count}}': 'Observades per primera vegada: {{count}}',
  'Marked stale: {{count}}': 'Marcades com a obsoletes: {{count}}',
  'Reactivated: {{count}}': 'Reactivades: {{count}}',
  'Skipped archive collisions: {{count}}':
    "Col·lisions d'arxivament omeses: {{count}}",
  'Archive candidates:': "Candidates a l'arxivament:",
  'Skipped archive collisions:': "Col·lisions d'arxivament omeses:",
  'Skipped rename errors: {{count}}':
    'Errors de canvi de nom omesos: {{count}}',
  'Skipped rename errors:': 'Errors de canvi de nom omesos:',
  '{{verb}}: {{count}}': '{{verb}}: {{count}}',
  'Would archive': "S'arxivarien",
  Archived: 'Arxivades',
  'Failed to read auto-skill curator status: {{message}}':
    "No s'ha pogut llegir l'estat del gestor d'habilitats automàtiques: {{message}}",
  'Usage: /curator run [--dry-run]': 'Ús: /curator run [--dry-run]',
  'Failed to run auto-skill curator: {{message}}':
    "No s'ha pogut executar el gestor d'habilitats automàtiques: {{message}}",
  'Usage: /curator restore <directory>': 'Ús: /curator restore <directori>',
  'Restored auto-skill: {{name}}': 'Habilitat automàtica restaurada: {{name}}',
  'Failed to restore auto-skill: {{message}}':
    "No s'ha pogut restaurar l'habilitat automàtica: {{message}}",
  'Exclude an auto-skill from automatic maintenance.':
    'Exclou una habilitat automàtica del manteniment automàtic.',
  'Return a pinned auto-skill to automatic maintenance.':
    'Retorna una habilitat automàtica fixada al manteniment automàtic.',
  'Usage: /curator pin <directory>': 'Ús: /curator pin <directori>',
  'Usage: /curator unpin <directory>': 'Ús: /curator unpin <directori>',
  'Pinned auto-skill: {{name}}': 'Habilitat automàtica fixada: {{name}}',
  'Unpinned auto-skill: {{name}}': 'Habilitat automàtica desfixada: {{name}}',
  'Failed to update auto-skill pin: {{message}}':
    "No s'ha pogut actualitzar la fixació de l'habilitat automàtica: {{message}}",
  'Auto-skill curator changes are disabled in safe mode.':
    "Els canvis del gestor d'habilitats automàtiques estan desactivats en mode segur.",
  'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.':
    "Els canvis del gestor d'habilitats automàtiques només estan disponibles en espais de treball de confiança. Marca aquesta carpeta com a fiable amb `/trust` i torna-ho a provar.",
  'Kept model as {{model}}': 'Model mantingut com a {{model}}',

  // ============================================================================
  // Goal budget stop-reason
  // ============================================================================
  'goal.reason.token_budget':
    "L’objectiu ha esgotat el seu pressupost autònom de crèdits de token ({{count}} {{unit}}). Reprèn l’objectiu per autoritzar una altra finestra de pressupost, o elimina'l.",
  'goal.reason.turn_budget':
    "L’objectiu ha esgotat el seu pressupost de torns ({{count}} {{unit}}). Reprèn l’objectiu per autoritzar una altra finestra de torns, o elimina'l.",
  'goal.reason.time_budget':
    "L’objectiu ha esgotat el seu pressupost de temps actiu ({{count}} {{unit}}). Reprèn l’objectiu per autoritzar una altra finestra de temps, o elimina'l.",
  'goal.reason.unit.token.one': 'crèdit de token',
  'goal.reason.unit.token.few': 'crèdits de token',
  'goal.reason.unit.token.many': 'crèdits de token',
  'goal.reason.unit.turn.one': 'torn',
  'goal.reason.unit.turn.few': 'torns',
  'goal.reason.unit.turn.many': 'torns',
  'goal.reason.unit.minute.one': 'minut',
  'goal.reason.unit.minute.few': 'minuts',
  'goal.reason.unit.minute.many': 'minuts',
  'goal.reason.unit.second.one': 'segon',
  'goal.reason.unit.second.few': 'segons',
  'goal.reason.unit.second.many': 'segons',
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]':
    'Ús: /hooks [list | doctor | disable <objectiu|--broken|--all> | enable <objectiu|--all> | remove <objectiu> [--scope <àmbit>]]',
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.':
    'No hi ha cap sistema de hooks actiu per recarregar. Els canvis a la configuració de hooks tenen efecte després de reiniciar aquesta sessió.',
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.':
    "L'interruptor de tots els hooks s'ha desat, però el seu valor es llegeix quan s'inicialitza una sessió; reinicia aquesta sessió per aplicar-lo.",
  'Settings could not be read; the previous hooks are still active.':
    "No s'ha pogut llegir la configuració; els hooks anteriors continuen actius.",
  'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.':
    "No s'ha pogut llegir la configuració del sistema ({{paths}}); els seus hooks no han canviat i la resta d'edicions de hooks s'han aplicat.",
  'Settings written to {{scope}} could not be reloaded.':
    "La configuració escrita a {{scope}} no s'ha pogut recarregar.",
  'Workspace settings are not active here; use --scope user.':
    "La configuració de l'espai de treball no està activa aquí; utilitza --scope user.",
  'No {{event}} hooks are configured in {{scope}} settings.':
    'No hi ha hooks de {{event}} configurats a la configuració de {{scope}}.',
  'The {{event}} definition no longer exists.':
    'La definició de {{event}} ja no existeix.',
  'Already disabled in user settings: {{key}}.':
    "Ja desactivat a la configuració d'usuari: {{key}}.",
  'All {{count}} broken hook(s) are already disabled in user settings.':
    "Tots els {{count}} hooks trencats ja estan desactivats a la configuració d'usuari.",
  'No matching entry for {{key}} was found in hooks.disabled.':
    "No s'ha trobat cap entrada per a {{key}} a hooks.disabled.",
  'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.':
    "S'ha mantingut l'entrada de nom {{name}} a hooks.disabled: un altre hook encara la utilitza.",
  'The same hook is still defined in system settings and keeps running; that file is administrator-owned.':
    "El mateix hook continua definit a la configuració del sistema i s'executa; aquest fitxer és propietat de l'administrador.",
  'Remove: /hooks remove {{target}}': 'Elimina: /hooks remove {{target}}',
  'Per-hook switches persist settings; they do not guarantee an immediate live-session change.':
    'Els commutadors per hook deseu la configuració; no garanteixen un canvi immediat en la sessió activa.',
  'A target is required.': 'Cal un objectiu.',
  'System hooks live in an administrator-owned settings file and cannot be removed here.':
    "Els hooks de sistema viuen en un fitxer de configuració propietat de l'administrador i no es poden eliminar aquí.",
  'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.':
    'La clau completa coincideix amb diverses definicions de hook en aquest àmbit. Elimina per un nom de hook únic o edita settings.json.',
  'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.':
    'La clau completa coincideix amb definicions de hook diferents entre àmbits. Especifica --scope user o --scope workspace, o elimina per un nom de hook únic.',
  'Removed {{key}} from {{scope}} settings.':
    "S'ha eliminat {{key}} de la configuració de {{scope}}.",
  '"{{target}}" matches more than one hook: {{candidates}}':
    '"{{target}}" coincideix amb més d\'un hook: {{candidates}}',
  'No hook matches "{{target}}".': 'Cap hook coincideix amb "{{target}}".',
  'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).':
    'Estat dels hooks: {{total}} configurats, {{broken}} trencats, {{warning}} avisos.',
  'No hook problems found.': "No s'han trobat problemes de hooks.",
  'Disable: /hooks disable {{key}}': 'Desactiva: /hooks disable {{key}}',
  'Disable every broken hook: /hooks disable --broken':
    'Desactiva tots els hooks trencats: /hooks disable --broken',
  'No broken hooks found.': "No s'han trobat hooks trencats.",
  'Disabled {{count}} broken hook(s) in user settings.':
    "S'han desactivat {{count}} hooks trencats a la configuració d'usuari.",
  'A target is required, or use --broken or --all.':
    'Cal un objectiu, o utilitzeu --broken o --all.',
  'Added {{key}} to hooks.disabled in user settings.':
    "S'ha afegit {{key}} a hooks.disabled a la configuració d'usuari.",
  'disableAllHooks set to false in user settings.':
    "disableAllHooks s'ha establert a false a la configuració d'usuari.",
  'Another scope overrides disableAllHooks with false.':
    'Un altre àmbit substitueix disableAllHooks per false.',
  'disableAllHooks set to true in user settings.':
    "disableAllHooks s'ha establert a true a la configuració d'usuari.",
  'Another scope still sets disableAllHooks: true.':
    'Un altre àmbit encara estableix disableAllHooks: true.',
  'A target is required, or use --all.': 'Cal un objectiu, o utilitzeu --all.',
  'Still disabled by hooks.disabled in: {{scopes}}.':
    'Encara desactivat per hooks.disabled a: {{scopes}}.',
  'Failed to update hooks: {{error}}':
    "No s'han pogut actualitzar els hooks: {{error}}",
  'Hook definitions reloaded.': 'Definicions de hooks recarregades.',
  'Hooks were saved, but reloading failed: {{error}}':
    "Els hooks s'han desat, però la recàrrega ha fallat: {{error}}",
  'Session hooks cannot be toggled: they are registered for this session only.':
    'Els hooks de sessió no es poden commutar: estan registrats només per a aquesta sessió.',
  'Hook enabled in {{scopes}} settings.':
    'Hook activat a la configuració de {{scopes}}.',
  'Hook disabled in {{scopes}} settings.':
    'Hook desactivat a la configuració de {{scopes}}.',
  'Changed hooks.disabled in {{scopes}} settings.':
    "S'ha canviat hooks.disabled a la configuració de {{scopes}}.",
  'All hooks are disabled by disableAllHooks.':
    'Tots els hooks estan desactivats per disableAllHooks.',
  'Workspace is untrusted: its hooks are listed but do not run.':
    "L'espai de treball no és de confiança: els seus hooks es llisten però no s'executen.",
  'All hooks are still disabled by disableAllHooks: true.':
    'Tots els hooks continuen desactivats per disableAllHooks: true.',
  'Failed to toggle hook: {{error}}':
    "No s'ha pogut commutar el hook: {{error}}",
  'disabled (hooks.disabled)': 'desactivat (hooks.disabled)',
  'disabled (enabled: false)': 'desactivat (enabled: false)',
  'Project hook settings are not available in this session.':
    'La configuració de hooks del projecte no està disponible en aquesta sessió.',
  'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Aquest hook està desactivat per "enabled": false a la definició de l\'extensió; edita el fitxer de hooks de l\'extensió per reactivar-lo.',
  'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Aquest hook està desactivat per "enabled": false a la seva definició; edita settings.json per reactivar-lo.',
  'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Continua desactivat per "enabled": false a la definició de l\'extensió; edita el fitxer de hooks de l\'extensió per reactivar-lo.',
  'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Continua desactivat per "enabled": false a la seva definició; edita settings.json per reactivar-lo.',
  'Space or d to toggle · Enter to select · Esc to go back':
    'Espai o d per commutar · Retorn per seleccionar · Esc per tornar',
  'Health:': 'Estat:',
  'Press Space or d to toggle this hook.':
    'Premeu Espai o d per commutar aquest hook.',
  'Space or d to toggle · Esc to go back':
    'Espai o d per commutar · Esc per tornar',
  'To add or modify hooks, edit settings.json directly or ask Qwen Code.':
    'Per afegir o modificar hooks, editeu settings.json directament o demaneu-ho a Qwen Code.',
  'PR dependency set: {{delivery}} → {{upstream}}':
    'Dependència PR establerta: {{delivery}} → {{upstream}}',
  'PR dependency cleared: {{delivery}}':
    'Dependència PR esborrada: {{delivery}}',
  'PR dependencies are supported only for GitHub HTTPS pull request URLs.':
    'Les dependències PR només admeten URL de pull request HTTPS de GitHub.',
  'A PR cannot depend on itself.': 'Una PR no pot dependre de si mateixa.',
  'Cannot set a dependency on a review or verify PR.':
    'No es pot establir una dependència en una PR de revisió o verificació.',
  'Multiple bindings match PR #{{number}}; cannot choose a dependency target.':
    'Diverses vinculacions coincideixen amb la PR #{{number}}; no es pot triar una dependència.',
  'Failed to update PR dependency: {{message}}':
    'No s’ha pogut actualitzar la dependència PR: {{message}}',
  'PR dependency conflict. Refresh with /pr before retrying.':
    'Conflicte de dependència de PR. Actualitzeu la llista amb /pr abans de tornar-ho a provar.',
  'Failed to update PR dependency.':
    'No s’ha pogut actualitzar la dependència PR.',
};
