/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Traducciones en español para Qwen Code CLI

export default {
  reviewing: 'en revisión',
  approved: 'aprobado',
  fallback: 'manual',
  cancelled: 'cancelado',
  classifier: 'clasificador',
  'shell fast path': 'ruta rápida de shell',
  'fast path': 'ruta rápida',
  'destructive guard': 'protección contra comandos destructivos',
  policy: 'política',
  'allow rule': 'regla de permiso',
  'classifier blocked': 'bloqueado por el clasificador',
  'destructive command': 'comando destructivo',
  'safety check': 'comprobación de seguridad',
  'ask rule': 'regla de consulta',
  'organization policy': 'política de la organización',
  'classifier unavailable': 'clasificador no disponible',
  'external write': 'escritura externa',
  'external read': 'lectura externa',
  'external directory': 'directorio externo',
  'blocked retry': 'reintento de una acción bloqueada',
  'consecutive blocks': 'bloqueos consecutivos',
  'repeatedly unavailable': 'no disponible repetidamente',
  'session denial limit': 'límite de denegaciones de la sesión',
  fast: 'rápido',
  main: 'principal',
  input: 'entrada',
  total: 'total',
  result: 'resultado',
  reason: 'motivo',
  source: 'origen',
  stage: 'etapa',
  'Reads outside the workspace require manual approval in AUTO mode.':
    'En modo automático, leer fuera del espacio de trabajo requiere aprobación manual.',
  'Writes outside the workspace require manual approval in AUTO mode.':
    'En modo automático, escribir fuera del espacio de trabajo requiere aprobación manual.',
  'Commands outside the workspace require manual approval in AUTO mode.':
    'En modo automático, ejecutar comandos fuera del espacio de trabajo requiere aprobación manual.',
  'Rewriting a commit requires manual approval in AUTO mode.':
    'En modo automático, reescribir un commit requiere aprobación manual.',
  'Auto mode previously blocked this exact action. Review it manually.':
    'El modo automático ya bloqueó esta misma acción. Revísala manualmente.',
  'Auto mode reached its consecutive denial limit on this action{{detail}}. Review it manually.':
    'El modo automático alcanzó el límite de rechazos consecutivos para esta acción{{detail}}. Revísala manualmente.',
  'Auto mode reached its session denial limit{{detail}}. Review it manually.':
    'El modo automático alcanzó el límite de rechazos de la sesión{{detail}}. Revisa la acción manualmente.',
  'Auto mode could not classify consecutive actions. Review this action manually.':
    'El modo automático no pudo clasificar varias acciones consecutivas. Revisa esta acción manualmente.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.":
    'El modo automático no pudo clasificar esta acción{{detail}}. Revísala manualmente. Para continuar sin el clasificador, se recomienda cambiar al modo predeterminado.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually.":
    'El modo automático no pudo clasificar esta acción{{detail}}. Revísala manualmente.',
  'Media upload failed. No video generation request was sent.':
    'No se pudo subir el archivo multimedia. No se envió ninguna solicitud de generación de vídeo.',
  'Video submission timed out.':
    'Se agotó el tiempo de espera del envío del vídeo.',
  'Invalid JSON response. Check the Base URL and video protocol.':
    'Respuesta JSON no válida. Comprueba la URL base y el protocolo de vídeo.',
  'Video service quota or balance exhausted. Check your credits and billing.':
    'Se agotó la cuota o el saldo del servicio de vídeo. Comprueba los créditos y la facturación.',
  'Reopen this session to resume tracking.':
    'Vuelve a abrir la sesión para reanudar el seguimiento.',
  'Reopen this session to resume downloading.':
    'Vuelve a abrir la sesión para reanudar la descarga.',
  'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.':
    'Respuesta de estado de vídeo no válida. Comprueba la URL base y el protocolo de vídeo y vuelve a abrir la sesión.',
  'Video task {{taskId}} completed.': 'Tarea de vídeo {{taskId}} completada.',
  'Video task {{taskId}} partially completed.':
    'Tarea de vídeo {{taskId}} completada parcialmente.',
  'Video task {{taskId}} failed.': 'Falló la tarea de vídeo {{taskId}}.',
  'Browse files with /artifacts.': 'Explora los archivos con /artifacts.',
  'Video file': 'Archivo de vídeo',
  'Last frame': 'Último fotograma',
  'No failed video download to retry.':
    'No hay descargas de vídeo fallidas para reintentar.',
  'Video download retry started.': 'Se reinició la descarga del vídeo.',
  'Could not retry the video download.':
    'No se pudo reintentar la descarga del vídeo.',
  'No background tasks.': 'No hay tareas en segundo plano.',
  'Background tasks ({{count}} total)':
    'Tareas en segundo plano ({{count}} en total)',
  'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.':
    'Consejo: con el campo vacío, pulsa ↓ para seleccionar las tareas en la parte inferior y luego Intro para ver los detalles y el progreso en tiempo real.',
  videos: 'vídeos',
  'text to video': 'texto a vídeo',
  'frames to video': 'fotogramas a vídeo',
  'reference to video': 'referencia a vídeo',
  'video editing': 'edición de vídeo',
  'video extension': 'extensión de vídeo',
  submitting: 'enviando',
  submission_unknown: 'envío sin confirmar',
  queued: 'en cola',
  running: 'en ejecución',
  downloading: 'descargando',
  download_failed: 'descarga fallida',
  publishing: 'publicando',
  partial: 'parcialmente completada',
  completed: 'completada',
  failed: 'fallida',
  unavailable: 'no disponible',
  paused: 'en pausa',
  pending: 'pendiente',
  saved: 'guardado',
  registered: 'registrado',
  '1 task done': '1 tarea completada',
  '{{count}} tasks done': '{{count}} tareas completadas',
  'Video generation failed or was canceled.':
    'La generación del vídeo falló o se canceló.',
  'Remote video task is no longer available.':
    'La tarea de vídeo remota ya no está disponible.',
  'Video saved. Last frame unavailable.':
    'Vídeo guardado. Último fotograma no disponible.',
  'Last frame saved. Video unavailable.':
    'Último fotograma guardado. Vídeo no disponible.',
  'Some generated files could not be downloaded.':
    'No se pudieron descargar algunos archivos generados.',
  'Video task tracking paused. Reopen this session to retry.':
    'Seguimiento de vídeo en pausa. Vuelve a abrir la sesión para reintentarlo.',
  'Restore the original video route and credentials to resume.':
    'Restaura la configuración de vídeo y las credenciales originales para continuar.',
  'Restore video service authorization to resume.':
    'Restaura la autorización del servicio de vídeo para continuar.',
  'Status temporarily unavailable. Retrying.':
    'Estado no disponible temporalmente. Reintentando.',
  'File saved. Reopen this session to retry artifact registration.':
    'Archivo guardado. Vuelve a abrir la sesión para reintentar el registro del artefacto.',
  'Saved output is missing or has changed.':
    'El archivo guardado falta o ha cambiado.',
  'File saved. Retrying artifact registration.':
    'Archivo guardado. Reintentando registrar el artefacto.',
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.':
    'Envío sin confirmar. No se recibió el ID de tarea del proveedor. El seguimiento en segundo plano está inactivo. Consulta al proveedor antes de reenviar la solicitud.',
  Artifacts: 'Artefactos',
  'Browse files produced across workspace sessions':
    'Explorar los archivos generados en las sesiones de este espacio de trabajo',
  'Current session': 'Sesión actual',
  'Previous sessions': 'Sesiones anteriores',
  '↑↓ Select · Enter Open · Space Preview · Esc Close':
    '↑↓ Seleccionar · Intro Abrir · Espacio Vista previa · Esc Cerrar',
  '↑↓ Select · Enter Open · Esc Back':
    '↑↓ Seleccionar · Intro Abrir · Esc Volver',
  'Esc Back': 'Esc Volver',
  'Loading artifacts…': 'Cargando artefactos…',
  'No matching artifacts': 'No hay artefactos coincidentes',
  'No artifacts in this workspace':
    'No hay artefactos en este espacio de trabajo',
  'Some sessions could not be read.': 'No se pudieron leer algunas sesiones.',
  'Artifacts are unavailable in this workspace.':
    'Los artefactos no están disponibles en este espacio de trabajo.',
  'File changed or unavailable. Check the original path and file type.':
    'El archivo cambió o no está disponible. Comprueba la ruta original y el tipo de archivo.',
  'Opening files requires a local desktop.':
    'Para abrir archivos se necesita un escritorio local.',
  'Could not open this file. Check the path and default application.':
    'No se pudo abrir el archivo. Comprueba la ruta y la aplicación predeterminada.',
  'PNG preview unavailable. Press Esc, then Enter to open locally.':
    'Vista previa de PNG no disponible. Pulsa Esc y luego Intro para abrir el archivo localmente.',
  user: 'usuario',
  assistant: 'asistente',
  thinking: 'pensando',
  task: 'tarea',
  compaction: 'compactación',
  info: 'información',
  warning: 'aviso',
  retry: 'reintento',
  'stop-hook': 'hook de parada',
  'away-recap': 'resumen de ausencia',
  'user-shell': 'comando de usuario',
  advisor: 'asesor',
  'arena-agent': 'agente de arena',
  'arena-session': 'sesión de arena',
  goal: 'objetivo',
  'Protected input': 'Entrada protegida',
  'Focused input. Cursor: {{position}}':
    'Entrada con foco. Cursor: {{position}}',
  'Unfocused input.': 'Entrada sin foco.',
  'Focused Prompt: {{value}}': 'Prompt con foco: {{value}}',
  'Prompt: {{value}}': 'Prompt: {{value}}',
  'Focused Input: {{value}}': 'Entrada con foco: {{value}}',
  'Input: {{value}}': 'Entrada: {{value}}',
  'Placeholder: {{value}}': 'Marcador: {{value}}',
  'Cursor: {{position}}': 'Cursor: {{position}}',
  'Selected {{value}}': 'Seleccionado {{value}}',
  'Disabled {{value}}': 'Desactivado {{value}}',
  'Focused Toggle on: {{value}}': 'Con foco, opción activada: {{value}}',
  'Focused Toggle off: {{value}}': 'Con foco, opción desactivada: {{value}}',
  'Toggle on: {{value}}': 'Opción activada: {{value}}',
  'Toggle off: {{value}}': 'Opción desactivada: {{value}}',
  'Conversation cleared.': 'Conversación borrada.',
  '{{role}}: {{value}}': '{{role}}: {{value}}',
  'Revision {{value}}': 'Revisión {{value}}',
  Dialog: 'Diálogo',
  'Dialog closed. Focus: prompt.': 'Diálogo cerrado. Foco: prompt.',
  'Dialog closed.': 'Diálogo cerrado.',
  'Waiting for confirmation': 'Esperando confirmación',
  'Working. Escape to cancel.': 'Trabajando. Escape para cancelar.',
  'History items {{start}}-{{end}} of {{total}}':
    'Historial {{start}}-{{end}} de {{total}}',
  'Worktree: {{value}}': 'Worktree: {{value}}',
  'Workflow mode: on': 'Modo flujo de trabajo: activado',
  'Workflow mode: on (unavailable)':
    'Modo flujo de trabajo: activado (no disponible)',
  'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.':
    'Shift+Up/Down o PageUp/Down para leer el historial; Ctrl+Home/End para el primero/último.',
  "You've used up your weekly credits.{{reset}} You can wait or run /upgrade to get more credits.":
    'Has agotado tus créditos semanales.{{reset}} Puedes esperar o ejecutar /upgrade para obtener más créditos.',
  "You've used up your weekly credits.{{reset}} Please try again after the reset.":
    'Has agotado tus créditos semanales.{{reset}} Inténtalo de nuevo después del reinicio.',
  "You've used up your credits.{{reset}} Please try again after the reset.":
    'Has agotado tus créditos.{{reset}} Inténtalo de nuevo después del reinicio.',
  ' Your credits are expected to reset in {{time}}.':
    ' Se espera que tus créditos se reinicien en {{time}}.',
  '{{days}} and {{hours}}': '{{days}} y {{hours}}',
  '1 day': '1 día',
  '{{count}} days': '{{count}} días',
  '1 hour': '1 hora',
  '{{count}} hours': '{{count}} horas',
  Retry: 'Reintentar',
  'Connecting…': 'Conectando…',
  'Loading models from provider…': 'Cargando modelos del proveedor…',
  'Could not list models. Enter model IDs manually.':
    'No se pudieron listar los modelos. Introduce los ID de modelo manualmente.',
  'Recommended models · provider list unavailable, showing built-ins':
    'Modelos recomendados · lista del proveedor no disponible, se muestran los integrados',
  'Generated UI': 'IU generada',
  'Enable bundled Generated UI in supported local sessions. Restart the owning session to apply changes.':
    'Activar la IU generada incluida en sesiones locales compatibles. Reinicia la sesión propietaria para aplicar los cambios.',
  'Cannot disable an extension-provided MCP server here.':
    'No se puede desactivar aquí un servidor MCP proporcionado por una extensión.',
  'Cleared authentication for "{{name}}".':
    'Autenticación borrada para "{{name}}".',
  'MCP "{{name}}" disabled for all projects.':
    'MCP "{{name}}" desactivado para todos los proyectos.',
  'Enable extension "{{name}}" to manage this MCP server.':
    'Activa la extensión "{{name}}" para gestionar este servidor MCP.',
  'Extension-provided MCP servers cannot be favorited.':
    'Los servidores MCP de extensiones no se pueden marcar como favoritos.',
  'User level': 'Nivel de usuario',
  'Project level': 'Nivel de proyecto',
  'Clipboard text exceeds the {{limit}} MiB limit. Try pasting less text.':
    'El texto del portapapeles supera el límite de {{limit}} MiB. Intenta pegar menos texto.',
  'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.':
    'El pegado de imágenes del portapapeles no está disponible porque no se pudo cargar el módulo nativo. Reinstala Qwen Code o usa el método de instalación con npm.',
  'Clipboard image paste is unavailable: no supported clipboard tool was reached. On Linux, install `wl-clipboard` (Wayland) or `xclip` (X11), or set DISPLAY/WAYLAND_DISPLAY if running headless.':
    'El pegado de imágenes del portapapeles no está disponible: no se encontró ninguna herramienta de portapapeles compatible. En Linux, instala `wl-clipboard` (Wayland) o `xclip` (X11), o define DISPLAY/WAYLAND_DISPLAY si se ejecuta sin pantalla.',
  ' · {{marketplace}} (Tab to clear)': ' · {{marketplace}} (Tab para borrar)',
  '"{{name}}" {{state}}.': '"{{name}}" {{state}}.',
  '(Tab / ←→ to switch)': '(Tab / ←→ para cambiar)',
  '+ Add new marketplace': '+ Añadir marketplace',
  '+ Install a new extension': '+ Instalar una extensión nueva',
  Actions: 'Acciones',
  'Add Marketplace': 'Añadir marketplace',
  'Add a marketplace in the Sources tab to discover extensions.':
    'Añade un marketplace en la pestaña Orígenes para descubrir extensiones.',
  'Add new': 'Añadir',
  'Add to Favorites': 'Añadir a favoritos',
  'Added "{{name}}" to favorites.': 'Se añadió "{{name}}" a favoritos.',
  'Added marketplace "{{name}}".': 'Se añadió el marketplace "{{name}}".',
  'Adding...': 'Añadiendo...',
  'Back to extension list': 'Volver a la lista de extensiones',
  'Browse extensions ({{count}})': 'Explorar extensiones ({{count}})',
  'By: {{a}}': 'Por: {{a}}',
  'Change scope': 'Cambiar ámbito',
  'Change scope for "{{name}}":': 'Cambiar ámbito de "{{name}}":',
  'Changing scope...': 'Cambiando ámbito...',
  'Uninstalling "{{name}}"...': 'Desinstalando "{{name}}"...',
  'Update available for "{{name}}".': 'Hay una actualización para "{{name}}".',
  '"{{name}}" is already up to date.': '"{{name}}" ya está actualizado.',
  'Checking "{{name}}" for updates...':
    'Comprobando actualizaciones de "{{name}}"...',
  '"{{name}}" does not support update checks.':
    '"{{name}}" no admite comprobación de actualizaciones.',
  '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).':
    'No se pueden comprobar actualizaciones de "{{name}}" (los plugins del marketplace de Claude se actualizan reinstalando).',
  'Failed to check "{{name}}" for updates.':
    'No se pudieron comprobar las actualizaciones de "{{name}}".',
  'Claude plugin marketplace': 'Marketplace de plugins de Claude',
  Commands: 'Comandos',
  'Components:': 'Componentes:',
  'Mod:': 'Mod:',
  'not running: {{reason}}': 'no se ejecuta: {{reason}}',
  'Skipped:': 'Omitidos:',
  'hooks for {{events}}': 'hooks de {{events}}',
  'Failures:': 'Fallos:',
  '{{count}} in this session, last: {{failure}}':
    '{{count}} en esta sesión, el último: {{failure}}',
  'another Mod was disabled or removed; restart to run the rest':
    'se desactivó o eliminó otro Mod; reinicia para ejecutar los demás',
  'Could not load this marketplace.': 'No se pudo cargar este marketplace.',
  'Current: {{scope}}': 'Actual: {{scope}}',
  Disabled: 'Desactivado',
  Discover: 'Descubrir',
  'Disabling "{{name}}"...': 'Desactivando "{{name}}"...',
  'Disabling MCP "{{name}}"...': 'Desactivando MCP "{{name}}"...',
  'Discover extensions': 'Descubrir extensiones',
  'Discovering extensions...': 'Descubriendo extensiones...',
  'Enabling "{{name}}"...': 'Activando "{{name}}"...',
  'Enabling MCP "{{name}}"...': 'Activando MCP "{{name}}"...',
  'Enter extension source:': 'Introduce el origen de la extensión:',
  'Enter marketplace source (Claude format):':
    'Introduce el origen del marketplace (formato Claude):',
  'Examples:': 'Ejemplos:',
  'Extension details': 'Detalles de la extensión',
  'Extension v{{version}}': 'Extensión v{{version}}',
  'Extensions are not available in this environment.':
    'Las extensiones no están disponibles en este entorno.',
  'Failed to open {{url}}': 'No se pudo abrir {{url}}',
  Favorites: 'Favoritos',
  'Global (User Scope)': 'Global (ámbito de usuario)',
  'Install Extension': 'Instalar extensión',
  'Install for the current workspace (project scope)':
    'Instalar en el espacio de trabajo actual (ámbito de proyecto)',
  'Install for you (user scope)': 'Instalar para ti (ámbito de usuario)',
  'Install {{count}} extension(s) to which scope?':
    '¿En qué ámbito instalar {{count}} extensión(es)?',
  Installed: 'Instaladas',
  'Installed extension "{{name}}".': 'Extensión "{{name}}" instalada.',
  'Installed extensions ({{count}}):': 'Extensiones instaladas ({{count}}):',
  'Installed {{count}} extension(s).': 'Se instalaron {{count}} extensión(es).',
  '{{name}}: installed, but the scope rollback failed — it may be disabled at all scopes; re-enable it from the Installed tab.':
    '{{name}}: instalada, pero falló la reversión del ámbito — puede estar desactivada en todos los ámbitos; vuelve a activarla desde la pestaña Instaladas.',
  'Could not change scope, and the rollback also failed — "{{name}}" may be disabled at all scopes. Re-enable it from the Installed tab. ({{error}})':
    'No se pudo cambiar el ámbito y la reversión también falló — "{{name}}" puede estar desactivada en todos los ámbitos. Vuelve a activarla desde la pestaña Instaladas. ({{error}})',
  'Installed {{ok}}, failed {{fail}}: {{detail}}':
    'Instaladas {{ok}}, fallidas {{fail}}: {{detail}}',
  'Installing...': 'Instalando...',
  'Last updated: {{date}}': 'Última actualización: {{date}}',
  MCP: 'MCP',
  'MCP "{{name}}" {{state}}.': 'MCP "{{name}}" {{state}}.',
  'MCP servers': 'Servidores MCP',
  'Mark for Update': 'Marcar para actualizar',
  Marketplaces: 'Mercados',
  'No extensions discovered.': 'No se descubrieron extensiones.',
  'No extensions match your search.':
    'Ninguna extensión coincide con la búsqueda.',
  'No extensions or marketplaces added yet.':
    'Aún no hay extensiones ni marketplaces añadidos.',
  'No homepage available.': 'No hay página de inicio disponible.',
  'No installable extensions selected.':
    'No hay extensiones instalables seleccionadas.',
  'No plugins or MCP servers installed.':
    'No hay plugins ni servidores MCP instalados.',
  None: 'Ninguno',
  'Note: Uninstall permanently removes this extension.':
    'Nota: desinstalar elimina esta extensión de forma permanente.',
  'Open homepage': 'Abrir página de inicio',
  'Project (Workspace)': 'Proyecto (espacio de trabajo)',
  'Refreshed {{count}} extension(s).':
    'Se actualizaron {{count}} extensión(es).',
  'Remove from Favorites': 'Quitar de favoritos',
  'Remove marketplace': 'Quitar marketplace',
  'Remove marketplace "{{name}}"?': '¿Quitar el marketplace "{{name}}"?',
  'Removed "{{name}}" from favorites.': 'Se quitó "{{name}}" de favoritos.',
  'Removed marketplace "{{name}}".': 'Se quitó el marketplace "{{name}}".',
  'Scope:': 'Ámbito:',
  'Set "{{name}}" scope to {{scope}}.':
    'Ámbito de "{{name}}" establecido en {{scope}}.',
  Sources: 'Orígenes',
  'Type to search · Space to toggle · Enter to view · Ctrl+R refresh · Esc to go back':
    'Escribe para buscar · Espacio para alternar · Enter para ver · Ctrl+R actualizar · Esc para volver',
  Uninstall: 'Desinstalar',
  'Uninstalled "{{name}}".': 'Se desinstaló "{{name}}".',
  'Update Now': 'Actualizar ahora',
  'Update marketplace': 'Actualizar marketplace',
  'Update marketplace (last updated {{date}})':
    'Actualizar marketplace (última actualización {{date}})',
  'Could not update marketplace "{{name}}".':
    'No se pudo actualizar el marketplace "{{name}}".',
  'Updated "{{name}}".': 'Se actualizó "{{name}}".',
  'Updated marketplace "{{name}}".': 'Se actualizó el marketplace "{{name}}".',
  'Use the Discover tab to find and install plugins.':
    'Usa la pestaña Descubrir para encontrar e instalar plugins.',
  'Version: {{v}}': 'Versión: {{v}}',
  'Will install:': 'Se instalará:',
  'Would open: {{url}}': 'Se abriría: {{url}}',
  'Y/Enter to confirm · N/Esc to cancel':
    'Y/Enter para confirmar · N/Esc para cancelar',
  'Press R to retry · Esc to go back':
    'Pulsa R para reintentar · Esc para volver',
  'Enter to select · R refresh · Esc to go back':
    'Enter para seleccionar · R actualizar · Esc para volver',
  'from {{marketplace}}': 'de {{marketplace}}',
  installed: 'instalada',
  '{{count}} Agents': '{{count}} agentes',
  '{{count}} Workflows': '{{count}} flujos de trabajo',
  '{{count}} Commands': '{{count}} comandos',
  '{{count}} MCP': '{{count}} MCP',
  '{{count}} Skills': '{{count}} habilidades',
  '{{count}} available extensions': '{{count}} extensiones disponibles',
  '↑ more above': '↑ más arriba',
  '↑↓ navigate · Enter open · d remove marketplace · Esc close':
    '↑↓ navegar · Enter abrir · d quitar marketplace · Esc cerrar',
  '↑↓ navigate · Enter select · Esc close':
    '↑↓ navegar · Enter seleccionar · Esc cerrar',
  '↑↓ navigate · Enter select · d remove marketplace · Esc close':
    '↑↓ navegar · Enter seleccionar · d quitar marketplace · Esc cerrar',
  '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close':
    '↑↓ navegar · Espacio activar/desactivar · f favorito · Enter detalles · Esc cerrar',
  '↓ more below': '↓ más abajo',
  '⚠ Make sure you trust an extension before installing, updating, or using it. We cannot verify what MCP servers, files, or other software an extension includes, or that it works as intended. See the extension homepage for more information.':
    '⚠ Asegúrate de confiar en una extensión antes de instalarla, actualizarla o usarla. No podemos verificar qué servidores MCP, archivos u otro software incluye, ni que funcione como se espera. Consulta la página de inicio de la extensión para más información.',
  'toolDisplayName.Exec': 'Ejecutar',
  'toolDisplayName.Edit': 'Editar',
  'toolDisplayName.WriteFile': 'Escribir archivo',
  'toolDisplayName.ReadFile': 'Leer archivo',
  'toolDisplayName.ZoomImage': 'Ampliar imagen',
  'toolDisplayName.Grep': 'Grep',
  'toolDisplayName.Glob': 'Glob',
  'toolDisplayName.Shell': 'Ejecutar comando',
  'toolDisplayName.Shell Command': 'Comando de shell',
  'toolDisplayName.TodoList': 'Lista de tareas',
  'toolDisplayName.Goal': 'Objetivo',
  'toolDisplayName.UpdateGoal': 'Actualizar objetivo',
  'toolDisplayName.ProposeGoal': 'Proponer objetivo',
  'toolDisplayName.SaveMemory': 'Guardar memoria',
  'toolDisplayName.ManageMemory': 'Gestionar memoria',
  'toolDisplayName.SearchMemory': 'Buscar memoria',
  'toolDisplayName.Agent': 'Agent',
  'toolDisplayName.Advisor': 'Asesor',
  'toolDisplayName.Artifact': 'Artefacto',
  'toolDisplayName.RecordArtifact': 'Registrar artefacto',
  'toolDisplayName.RecordSource': 'Registrar origen',
  'toolDisplayName.ReportFindings': 'Informar hallazgos',
  'toolDisplayName.DisplayImage': 'Mostrar imagen',
  'toolDisplayName.PruneToolResult': 'Recortar resultado',
  'toolDisplayName.Skill': 'Habilidad',
  'toolDisplayName.EnterPlanMode': 'Entrar en modo plan',
  'toolDisplayName.ExitPlanMode': 'Salir del modo plan',
  'toolDisplayName.WebFetch': 'Obtener web',
  'toolDisplayName.WebSearch': 'Buscar en la web',
  'toolDisplayName.ListFiles': 'Listar archivos',
  'toolDisplayName.Lsp': 'LSP',
  'toolDisplayName.AskUserQuestion': 'Preguntar al usuario',
  'toolDisplayName.AskUserQuestionAsync': 'Preguntar al usuario (async)',
  'toolDisplayName.WaitForUserInput': 'Esperar respuesta',
  'toolDisplayName.CronCreate': 'Crear tarea programada',
  'toolDisplayName.CronList': 'Listar tareas programadas',
  'toolDisplayName.CronDelete': 'Eliminar tarea programada',
  'toolDisplayName.AutofixPr': 'Autocorregir PR',
  'toolDisplayName.LoopWakeup': 'Despertar bucle',
  'toolDisplayName.CreateSubSession': 'Crear subsesión',
  'toolDisplayName.ListSubSessions': 'Listar subsesiones',
  'toolDisplayName.WaitSubSessions': 'Esperar subsesiones',
  'toolDisplayName.ListAgents': 'Listar Agent',
  'toolDisplayName.TaskCreate': 'Crear tarea',
  'toolDisplayName.TaskUpdate': 'Actualizar tarea',
  'toolDisplayName.TaskList': 'Listar tareas de equipo',
  'toolDisplayName.TaskStop': 'Detener tarea',
  'toolDisplayName.TeamCreate': 'Crear equipo',
  'toolDisplayName.TeamDelete': 'Eliminar equipo',
  'toolDisplayName.TeamPlanApproval': 'Aprobar plan de equipo',
  'toolDisplayName.SendMessage': 'Enviar mensaje',
  'toolDisplayName.RequestShutdown': 'Solicitar apagado',
  'toolDisplayName.StructuredOutput': 'Salida estructurada',
  'toolDisplayName.Monitor': 'Monitorizar',
  'toolDisplayName.NotebookEdit': 'Editar Notebook',
  'toolDisplayName.ToolSearch': 'Buscar herramientas',
  'toolDisplayName.ToolCall': 'Llamar herramienta',
  'toolDisplayName.EnterWorktree': 'Entrar en worktree',
  'toolDisplayName.ExitWorktree': 'Salir del worktree',
  'toolDisplayName.Workflow': 'Flujo de trabajo',
  'toolDisplayName.ReadMcpResource': 'Leer recurso MCP',
  'toolDisplayName.McpEvents': 'Eventos MCP',
  'toolDisplayName.SubscribeMcpEvent': 'Suscribirse a evento MCP',
  'toolDisplayName.ImageGen': 'Generar imagen',
  'toolDisplayName.VideoGen': 'Generar vídeo',
  'toolDisplayName.DownsampleImage': 'Reducir imagen',
  'toolDisplayName.DownscaleVideo': 'Reducir vídeo',
  'toolDisplayName.DownsampleAudio': 'Reducir audio',
  'toolDisplayName.ExtractKeyframes': 'Extraer fotogramas',
  'toolDisplayName.ExtractAudio': 'Extraer audio',
  'toolDisplayName.ClipVideo': 'Recortar vídeo',
  'toolDisplayName.ClipImage': 'Recortar imagen',
  'toolDisplayName.ClipAudio': 'Recortar audio',
  'toolDisplayName.CaptionImage': 'Describir imagen',
  'toolDisplayName.CaptionAudio': 'Describir audio',
  'toolDisplayName.OcrImage': 'OCR de imagen',
  'toolDisplayName.UnderstandVideoSegments': 'Entender segmentos de vídeo',
  'toolDisplayName.ConvertImage': 'Convertir imagen',
  'toolDisplayName.TranscribeAudio': 'Transcribir audio',
  'toolDisplayName.RecallMediaMemory': 'Recuperar memoria multimedia',
  'toolDisplayName.GetContextRemaining': 'Consultar contexto restante',
  '[fixed-only: runs via media policies, not the model]':
    '[solo fijo: se ejecuta mediante políticas de medios, no el modelo]',
  '↑ to manage attachments': '↑ para gestionar adjuntos',
  '← → select, Delete to remove, ↓ to exit':
    '← → seleccionar, Delete para quitar, ↓ para salir',
  'Attachments: ': 'Adjuntos: ',
  'Basics:': 'Conceptos básicos:',
  'Add context': 'Añadir contexto',
  'Use {{symbol}} to specify files for context (e.g., {{example}}) to target specific files or folders.':
    'Usa {{symbol}} para indicar archivos de contexto (p. ej., {{example}}) y apuntar a archivos o carpetas concretos.',
  '@': '@',
  '@src/myFile.ts': '@src/myFile.ts',
  'Shell mode': 'Modo shell',
  'YOLO mode': 'Modo YOLO',
  'Auto mode': 'Modo automático',
  'auto_mode.entry_notice':
    'Modo automático activado.\n   Un clasificador LLM evalúa cada llamada a herramienta: las acciones seguras se aprueban solas,\n   las arriesgadas se bloquean. Salir: Shift+Tab o /approval-mode default.',
  'plan mode': 'modo plan',
  'auto-accept edits': 'aceptar ediciones automáticamente',
  'Accepting edits': 'Aceptando ediciones',
  '(shift + tab to cycle)': '(shift + tab para ciclar)',
  '(tab to cycle)': '(tab para ciclar)',
  'Execute shell commands via {{symbol}} (e.g., {{example1}}) or use natural language (e.g., {{example2}}).':
    'Ejecuta comandos de shell con {{symbol}} (p. ej., {{example1}}) o usa lenguaje natural (p. ej., {{example2}}).',
  '!': '!',
  '!npm run start': '!npm run start',
  'start server': 'iniciar servidor',
  'Commands:': 'Comandos:',
  'shell command': 'comando de shell',
  'Model Context Protocol command (from external servers)':
    'Comando de Model Context Protocol (de servidores externos)',
  'Keyboard Shortcuts:': 'Atajos de teclado:',
  'Toggle this help display': 'Mostrar u ocultar esta ayuda',
  'Toggle shell mode': 'Activar o desactivar el modo shell',
  'Open command menu': 'Abrir el menú de comandos',
  'Add file context': 'Añadir contexto de archivo',
  'Accept suggestion / Autocomplete': 'Aceptar sugerencia / Autocompletar',
  'Reverse search history': 'Buscar hacia atrás en el historial',
  'Press ? again to close': 'Pulsa ? de nuevo para cerrar',
  'for shell mode': 'para el modo shell',
  'for commands': 'para comandos',
  'for file paths': 'para rutas de archivo',
  'to clear input': 'para borrar la entrada',
  'to cycle approvals': 'para ciclar aprobaciones',
  'to quit': 'para salir',
  'for newline': 'para nueva línea',
  'to clear screen': 'para limpiar la pantalla',
  'to search history': 'para buscar en el historial',
  'to paste images': 'para pegar imágenes',
  'for external editor': 'para el editor externo',
  'to expand details': 'para expandir detalles',
  'Jump through words in the input': 'Saltar entre palabras de la entrada',
  'Close dialogs, cancel requests, or quit application':
    'Cerrar diálogos, cancelar peticiones o salir de la aplicación',
  'New line': 'Nueva línea',
  'New line (Alt+Enter works for certain linux distros)':
    'Nueva línea (Alt+Enter funciona en algunas distribuciones de Linux)',
  'Clear the screen': 'Limpiar la pantalla',
  'Open input in external editor': 'Abrir la entrada en un editor externo',
  'Send message': 'Enviar mensaje',
  'Initializing...': 'Inicializando...',
  'Connecting to MCP servers... ({{connected}}/{{total}})':
    'Conectando a servidores MCP... ({{connected}}/{{total}})',
  'Type your message or @path/to/file': 'Escribe tu mensaje o @ruta/al/archivo',
  '? for shortcuts': '? para atajos',
  'Pasting…': 'Pegando…',
  "Press 'i' for INSERT mode and 'Esc' for NORMAL mode.":
    "Pulsa 'i' para el modo INSERT y 'Esc' para el modo NORMAL.",
  'Cancel operation / Clear input (double press)':
    'Cancelar operación / Borrar entrada (doble pulsación)',
  'Cycle approval modes': 'Ciclar modos de aprobación',
  'Cycle through your prompt history': 'Recorrer el historial de prompts',
  'For a full list of shortcuts, see {{docPath}}':
    'Para la lista completa de atajos, consulta {{docPath}}',
  'docs/keyboard-shortcuts.md': 'docs/keyboard-shortcuts.md',
  'for help on Qwen Code': 'para ayuda sobre Qwen Code',
  'show version info': 'Mostrar información de versión',
  'show paths for current session files and logs':
    'mostrar rutas de archivos y registros de la sesión actual',
  'submit a bug report': 'enviar un informe de error',
  Status: 'Estado',
  'Qwen Code': 'Qwen Code',
  Runtime: 'Entorno de ejecución',
  OS: 'SO',
  Auth: 'Autenticación',
  Model: 'Modelo',
  'Fast Model': 'Modelo rápido',
  Sandbox: 'Sandbox',
  'Session ID': 'ID de sesión',
  'Base URL': 'URL base',
  Proxy: 'Proxy',
  'Memory Usage': 'Uso de memoria',
  'IDE Client': 'Cliente IDE',
  'Analyzes the project and creates a tailored QWEN.md file.':
    'Analiza el proyecto y crea un archivo QWEN.md adaptado.',
  'List available Qwen Code tools. Usage: /tools [desc]':
    'Listar las herramientas disponibles de Qwen Code. Uso: /tools [desc]',
  'Open the skills panel (browse, search, toggle, pick).':
    'Abrir el panel de habilidades (explorar, buscar, alternar, elegir).',
  'Move this session to a new working directory':
    'Mover esta sesión a un directorio de trabajo nuevo',
  'Wait for background agents to finish or stop them in /tasks before changing directories.':
    'Espera a que terminen los agentes en segundo plano o detenlos en /tasks antes de cambiar de directorio.',
  'Manage Skills': 'Gestionar habilidades',
  'Skills configuration saved.': 'Configuración de habilidades guardada.',
  'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.':
    'Configuración de habilidades guardada, pero falló la actualización: {{error}}. Reinicia para asegurar que se aplique el nuevo estado.',
  'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.':
    'El espacio de trabajo no es de confianza; la configuración combinada ignora los ajustes del espacio de trabajo. Ejecuta /trust primero para persistir aquí los cambios de habilidades, o edita ~/.qwen/settings.json directamente para gestionar habilidades en el ámbito de usuario.',
  'SkillManager not available.': 'SkillManager no disponible.',
  'Loading skills…': 'Cargando habilidades…',
  'Failed to load skills: {{error}}':
    'No se pudieron cargar las habilidades: {{error}}',
  'Failed to save skills configuration: {{error}}':
    'No se pudo guardar la configuración de habilidades: {{error}}',
  'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.':
    'Todas las habilidades disponibles están desactivadas. Edita ~/.qwen/settings.json o .qwen/settings.json (skills.disabled) para volver a activarlas.',
  'Press esc to close.': 'Pulsa esc para cerrar.',
  '{{count}} skills · ': '{{count}} habilidades · ',
  '{{matched}} / {{total}} skills · ': '{{matched}} / {{total}} habilidades · ',
  'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope':
    'Espacio alternar · Enter elegir (rellenar entrada) · Esc guardar y salir · ámbito del espacio de trabajo',
  'Search:': 'Buscar:',
  'type to filter…': 'escribe para filtrar…',
  'No skills are currently available.': 'No hay habilidades disponibles ahora.',
  'No skills match the search.': 'Ninguna habilidad coincide con la búsqueda.',
  'Locked by settings entries you cannot toggle here:':
    'Bloqueadas por entradas de configuración que no puedes alternar aquí:',
  '{{count}} locked not shown': '{{count}} bloqueadas no mostradas',
  'higher scope': 'ámbito superior',
  '  {{name}} {{description}}  [locked: {{scope}}]':
    '  {{name}} {{description}}  [bloqueada: {{scope}}]',
  '↑/↓ navigate · backspace edits search':
    '↑/↓ navegar · retroceso edita la búsqueda',
  Bundled: 'Incluida',
  'Available Qwen Code CLI tools:':
    'Herramientas disponibles de Qwen Code CLI:',
  'No tools available': 'No hay herramientas disponibles',
  'View or change the approval mode for tool usage':
    'Ver o cambiar el modo de aprobación para el uso de herramientas',
  'Invalid approval mode "{{arg}}". Valid modes: {{modes}}':
    'Modo de aprobación no válido "{{arg}}". Modos válidos: {{modes}}',
  'Approval mode set to "{{mode}}"':
    'Modo de aprobación establecido en "{{mode}}"',
  'View or change the language setting': 'Ver o cambiar el idioma',
  'List background tasks (text dump — interactive dialog opens via the footer pill)':
    'Listar tareas en segundo plano (volcado de texto — el diálogo interactivo se abre con la pastilla del pie)',
  'Delete a previous session': 'Eliminar una sesión anterior',
  'Run installation and environment diagnostics':
    'Ejecutar diagnósticos de instalación y entorno',
  'Browse dynamic model catalogs and choose which models stay enabled locally':
    'Explorar catálogos dinámicos de modelos y elegir qué modelos quedan activados en local',
  'Generate a one-line session recap now':
    'Generar ahora un resumen de una línea de la sesión',
  'Rename the current conversation. --auto lets the fast model pick a title.':
    'Renombrar la conversación actual. --auto deja que el modelo rápido elija un título.',
  'Rewind conversation to a previous turn':
    'Rebobinar la conversación a un turno anterior',
  'Rewind Conversation': 'Rebobinar conversación',
  'No user turns to rewind to.':
    'No hay turnos de usuario a los que rebobinar.',
  'Rewind to: ': 'Rebobinar a: ',
  'Restore code and conversation': 'Restaurar código y conversación',
  'Restore conversation only': 'Restaurar solo la conversación',
  'Restore code only': 'Restaurar solo el código',
  'Never mind': 'Da igual',
  'Computing file changes...': 'Calculando cambios de archivos...',
  'Restoring...': 'Restaurando...',
  'Restored {{count}} file(s).': 'Se restauraron {{count}} archivo(s).',
  'Failed to restore files: {{error}}':
    'No se pudieron restaurar los archivos: {{error}}',
  'Rewind failed: {{error}}': 'Falló el rebobinado: {{error}}',
  'Cannot rewind conversation: no active model client.':
    'No se puede rebobinar la conversación: no hay cliente de modelo activo.',
  'Code restored, but conversation could not be rewound (no active client).':
    'Código restaurado, pero no se pudo rebobinar la conversación (no hay cliente activo).',
  'Conversation rewound. Edit your prompt and press Enter to continue.':
    'Conversación rebobinada. Edita tu prompt y pulsa Enter para continuar.',
  'Rewinding does not affect files edited manually or via shell commands.':
    'Rebobinar no afecta a archivos editados a mano o mediante comandos de shell.',
  'Cannot rewind to a turn that was compressed. Try a more recent turn.':
    'No se puede rebobinar a un turno que se comprimió. Prueba un turno más reciente.',
  'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.':
    'No se puede rebobinar la conversación a este turno: ya no coincide con el historial del modelo (por ejemplo, tras un reintento). Prueba un turno más reciente.',
  'Cannot safely restore {{files}}. The files changed or their history is incomplete.':
    'No se puede restaurar {{files}} de forma segura. Los archivos cambiaron o su historial está incompleto.',
  'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).':
    'La restauración de archivos no está disponible para este turno (no hay cambios capturados, o este turno es anterior a la sesión actual).',
  '(+{{insertions}} -{{deletions}} in {{count}} file)':
    '(+{{insertions}} -{{deletions}} en {{count}} archivo)',
  '(+{{insertions}} -{{deletions}} in {{count}} files)':
    '(+{{insertions}} -{{deletions}} en {{count}} archivos)',
  'Failed to restore {{count}} file(s): {{files}}':
    'No se pudieron restaurar {{count}} archivo(s): {{files}}',
  'Cannot restore files: this turn was created before file checkpointing was enabled.':
    'No se pueden restaurar archivos: este turno se creó antes de activar los puntos de control de archivos.',
  'No files needed to be restored.': 'No hacía falta restaurar ningún archivo.',
  '↑↓ to navigate · Enter to select · Esc to go back':
    '↑↓ para navegar · Enter para seleccionar · Esc para volver',
  '↑↓ to navigate · Enter to select · Esc to cancel':
    '↑↓ para navegar · Enter para seleccionar · Esc para cancelar',
  'Enter/Y to confirm · Esc/N to go back':
    'Enter/Y para confirmar · Esc/N para volver',
  'change the theme': 'cambiar el tema',
  'Select Theme': 'Seleccionar tema',
  Preview: 'Vista previa',
  '(Use Enter to select, Tab to configure scope)':
    '(Usa Enter para seleccionar, Tab para configurar el ámbito)',
  '(Use Enter to apply scope, Tab to go back)':
    '(Usa Enter para aplicar el ámbito, Tab para volver)',
  'Theme configuration unavailable due to NO_COLOR env variable.':
    'La configuración del tema no está disponible por la variable de entorno NO_COLOR.',
  'Theme "{{themeName}}" not found.': 'No se encontró el tema "{{themeName}}".',
  'Theme "{{themeName}}" not found in selected scope.':
    'No se encontró el tema "{{themeName}}" en el ámbito seleccionado.',
  'Clear conversation history and free up context':
    'Borrar el historial de conversación y liberar contexto',
  'Compresses the context by replacing it with a summary.':
    'Comprime el contexto sustituyéndolo por un resumen.',
  'Fast context compression without AI. Strips old tool outputs and thinking parts.':
    'Compresión rápida de contexto sin IA. Elimina salidas antiguas de herramientas y partes de pensamiento.',
  'open full Qwen Code documentation in your browser':
    'abrir la documentación completa de Qwen Code en el navegador',
  'Configuration not available.': 'Configuración no disponible.',
  'Connect an LLM provider': 'Conectar un proveedor LLM',
  'Copy to clipboard: reply, code (by lang), LaTeX, or Mermaid. N = Nth-latest message, index = block number':
    'Copiar al portapapeles: respuesta, código (por lenguaje), LaTeX o Mermaid. N = N-ésimo mensaje más reciente, índice = número de bloque',
  'Show working-tree change stats versus HEAD':
    'Mostrar estadísticas de cambios del árbol de trabajo respecto a HEAD',
  'Could not determine current working directory.':
    'No se pudo determinar el directorio de trabajo actual.',
  'Failed to compute git diff stats':
    'No se pudieron calcular las estadísticas del diff de git',
  'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.':
    'No hay diff disponible. O no es un repositorio git, falta HEAD, o hay un merge/rebase/cherry-pick/revert en curso.',
  'Clean working tree — no changes against HEAD.':
    'Árbol de trabajo limpio — sin cambios respecto a HEAD.',
  '{{count}} file changed, +{{added}} / -{{removed}}':
    '{{count}} archivo cambiado, +{{added}} / -{{removed}}',
  '{{count}} files changed, +{{added}} / -{{removed}}':
    '{{count}} archivos cambiados, +{{added}} / -{{removed}}',
  '{{count}} file changed': '{{count}} archivo cambiado',
  '{{count}} files changed': '{{count}} archivos cambiados',
  '…and {{hidden}} more (showing first {{shown}})':
    '…y {{hidden}} más (se muestran los primeros {{shown}})',
  '(binary)': '(binario)',
  '(binary, new)': '(binario, nuevo)',
  '(new)': '(nuevo)',
  '(new, partial)': '(nuevo, parcial)',
  '(deleted)': '(eliminado)',
  '(binary, deleted)': '(binario, eliminado)',
  'Manage subagents for specialized task delegation.':
    'Gestionar subagentes para delegar tareas especializadas.',
  'Manage existing subagents (view, edit, delete).':
    'Gestionar subagentes existentes (ver, editar, eliminar).',
  'Create a new subagent with guided setup.':
    'Crear un subagente nuevo con configuración guiada.',
  'Create a reusable skill from a knowledge source (file, URL, conversation, or text).':
    'Crear una habilidad reutilizable a partir de una fuente de conocimiento (archivo, URL, conversación o texto).',
  'The current model or provider does not support native video input for /learn. Switch to a video-capable model on an OpenAI-compatible provider and try again.':
    'El modelo o proveedor actual no admite entrada de vídeo nativa para /learn. Cambia a un modelo con vídeo en un proveedor compatible con OpenAI e inténtalo de nuevo.',
  'YouTube page URLs cannot be sent as native video input. Download the video into your workspace and pass the local video file path to /learn.':
    'Las URL de páginas de YouTube no se pueden enviar como entrada de vídeo nativa. Descarga el vídeo en tu espacio de trabajo y pasa la ruta local del archivo a /learn.',
  'The local video could not be attached for /learn.':
    'No se pudo adjuntar el vídeo local para /learn.',
  Agents: 'Agentes',
  'Choose Action': 'Elegir acción',
  'Edit {{name}}': 'Editar {{name}}',
  'Edit Tools: {{name}}': 'Editar herramientas: {{name}}',
  'Edit Color: {{name}}': 'Editar color: {{name}}',
  'Delete {{name}}': 'Eliminar {{name}}',
  'Unknown Step': 'Paso desconocido',
  'Esc to close': 'Esc para cerrar',
  Transcript: 'Transcripción',
  'Read {{count}} file': 'Leído {{count}} archivo',
  'Read {{count}} files': 'Leídos {{count}} archivos',
  'Reading {{count}} file': 'Leyendo {{count}} archivo',
  'Reading {{count}} files': 'Leyendo {{count}} archivos',
  'Edited {{count}} file': 'Editado {{count}} archivo',
  'Edited {{count}} files': 'Editados {{count}} archivos',
  'Editing {{count}} file': 'Editando {{count}} archivo',
  'Editing {{count}} files': 'Editando {{count}} archivos',
  'Wrote {{count}} file': 'Escrito {{count}} archivo',
  'Wrote {{count}} files': 'Escritos {{count}} archivos',
  'Writing {{count}} file': 'Escribiendo {{count}} archivo',
  'Writing {{count}} files': 'Escribiendo {{count}} archivos',
  'Searched {{count}} pattern': 'Buscado {{count}} patrón',
  'Searched {{count}} patterns': 'Buscados {{count}} patrones',
  'Searching {{count}} pattern': 'Buscando {{count}} patrón',
  'Searching {{count}} patterns': 'Buscando {{count}} patrones',
  'Listed {{count}} directory': 'Listado {{count}} directorio',
  'Listed {{count}} directories': 'Listados {{count}} directorios',
  'Listing {{count}} directory': 'Listando {{count}} directorio',
  'Listing {{count}} directories': 'Listando {{count}} directorios',
  'Ran {{count}} command': 'Ejecutado {{count}} comando',
  'Ran {{count}} commands': 'Ejecutados {{count}} comandos',
  'Running {{count}} command': 'Ejecutando {{count}} comando',
  'Running {{count}} commands': 'Ejecutando {{count}} comandos',
  'Ran {{count}} agent': 'Ejecutado {{count}} agente',
  'Ran {{count}} agents': 'Ejecutados {{count}} agentes',
  'Running {{count}} agent': 'Ejecutando {{count}} agente',
  'Running {{count}} agents': 'Ejecutando {{count}} agentes',
  'Used {{count}} tool': 'Usada {{count}} herramienta',
  'Used {{count}} tools': 'Usadas {{count}} herramientas',
  'Using {{count}} tool': 'Usando {{count}} herramienta',
  'Using {{count}} tools': 'Usando {{count}} herramientas',
  'Enter to select, ↑↓ to navigate, Esc to close':
    'Enter para seleccionar, ↑↓ para navegar, Esc para cerrar',
  'Esc to go back': 'Esc para volver',
  'Enter to confirm, Esc to cancel': 'Enter para confirmar, Esc para cancelar',
  'Enter to select, ↑↓ to navigate, Esc to go back':
    'Enter para seleccionar, ↑↓ para navegar, Esc para volver',
  'Enter to submit, Esc to go back': 'Enter para enviar, Esc para volver',
  'Invalid step: {{step}}': 'Paso no válido: {{step}}',
  'No subagents found.': 'No se encontraron subagentes.',
  "Use '/agents create' to create your first subagent.":
    "Usa '/agents create' para crear tu primer subagente.",
  '(built-in)': '(integrado)',
  '(overridden by project level agent)':
    '(anulado por un agente de nivel de proyecto)',
  'Project Level ({{path}})': 'Nivel de proyecto ({{path}})',
  'User Level ({{path}})': 'Nivel de usuario ({{path}})',
  'Built-in Agents': 'Agents integrados',
  'Extension Agents': 'Agents de extensión',
  'Using: {{count}} agents': 'En uso: {{count}} agentes',
  'View Agent': 'Ver Agent',
  'Edit Agent': 'Editar Agent',
  'Delete Agent': 'Eliminar Agent',
  Back: 'Atrás',
  'No agent selected': 'Ningún agente seleccionado',
  'File Path: ': 'Ruta del archivo: ',
  'Tools: ': 'Herramientas: ',
  'Color: ': 'Color: ',
  'Description:': 'Descripción:',
  'System Prompt:': 'Prompt del sistema:',
  'Open in editor': 'Abrir en el editor',
  'Edit tools': 'Editar herramientas',
  'Edit color': 'Editar color',
  '✗ Error:': '✗ Error:',
  'Are you sure you want to delete agent "{{name}}"?':
    '¿Seguro que quieres eliminar el agente "{{name}}"?',
  'Project Level (.qwen/agents/)': 'Nivel de proyecto (.qwen/agents/)',
  'User Level (~/.qwen/agents/)': 'Nivel de usuario (~/.qwen/agents/)',
  '✓ Subagent Created Successfully!': '✓ ¡Subagente creado correctamente!',
  'Subagent "{{name}}" has been saved to {{level}} level.':
    'El subagente "{{name}}" se ha guardado en el nivel {{level}}.',
  'Name: ': 'Nombre: ',
  'Location: ': 'Ubicación: ',
  '✗ Error saving subagent:': '✗ Error al guardar el subagente:',
  'Warnings:': 'Avisos:',
  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent':
    'El nombre "{{name}}" ya existe en el nivel {{level}} - se sobrescribirá el subagente existente',
  'Name "{{name}}" exists at user level - project level will take precedence':
    'El nombre "{{name}}" existe en el nivel de usuario - el nivel de proyecto tendrá prioridad',
  'Name "{{name}}" exists at project level - existing subagent will take precedence':
    'El nombre "{{name}}" existe en el nivel de proyecto - el subagente existente tendrá prioridad',
  'Description is over {{length}} characters':
    'La descripción supera {{length}} caracteres',
  'System prompt is over {{length}} characters':
    'El prompt del sistema supera {{length}} caracteres',
  'Step {{n}}: Choose Location': 'Paso {{n}}: Elegir ubicación',
  'Step {{n}}: Choose Generation Method':
    'Paso {{n}}: Elegir método de generación',
  'Generate with Qwen Code (Recommended)':
    'Generar con Qwen Code (recomendado)',
  'Manual Creation': 'Creación manual',
  'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)':
    'Describe qué debe hacer este subagente y cuándo debe usarse. (Sé exhaustivo para mejores resultados)',
  'e.g., Expert code reviewer that reviews code based on best practices...':
    'p. ej., Revisor experto que revisa código según buenas prácticas...',
  'Generating subagent configuration...':
    'Generando configuración del subagente...',
  'Failed to generate subagent: {{error}}':
    'No se pudo generar el subagente: {{error}}',
  'Step {{n}}: Describe Your Subagent': 'Paso {{n}}: Describe tu subagente',
  'Step {{n}}: Enter Subagent Name':
    'Paso {{n}}: Introduce el nombre del subagente',
  'Step {{n}}: Enter System Prompt':
    'Paso {{n}}: Introduce el prompt del sistema',
  'Step {{n}}: Enter Description': 'Paso {{n}}: Introduce la descripción',
  'Step {{n}}: Select Tools': 'Paso {{n}}: Seleccionar herramientas',
  'All Tools (Default)': 'Todas las herramientas (predeterminado)',
  'All Tools': 'Todas las herramientas',
  'Read-only Tools': 'Herramientas de solo lectura',
  'Read & Edit Tools': 'Herramientas de lectura y edición',
  'Read & Edit & Execution Tools':
    'Herramientas de lectura, edición y ejecución',
  'All tools selected, including MCP tools':
    'Todas las herramientas seleccionadas, incluidas las de MCP',
  'Selected tools:': 'Herramientas seleccionadas:',
  'Read-only tools:': 'Herramientas de solo lectura:',
  'Edit tools:': 'Herramientas de edición:',
  'Execution tools:': 'Herramientas de ejecución:',
  'Step {{n}}: Choose Background Color': 'Paso {{n}}: Elegir color de fondo',
  'Step {{n}}: Confirm and Save': 'Paso {{n}}: Confirmar y guardar',
  'Esc to cancel': 'Esc para cancelar',
  'Press Enter to save, e to save and edit, Esc to go back':
    'Pulsa Enter para guardar, e para guardar y editar, Esc para volver',
  'Press Enter to continue, {{navigation}}Esc to {{action}}':
    'Pulsa Enter para continuar, {{navigation}}Esc para {{action}}',
  cancel: 'cancelar',
  'go back': 'volver',
  '↑↓ to navigate, ': '↑↓ para navegar, ',
  'Enter a clear, unique name for this subagent.':
    'Introduce un nombre claro y único para este subagente.',
  'e.g., Code Reviewer': 'p. ej., Revisor de código',
  'Name cannot be empty.': 'El nombre no puede estar vacío.',
  "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.":
    'Escribe el prompt del sistema que define el comportamiento de este subagente. Sé exhaustivo para mejores resultados.',
  'e.g., You are an expert code reviewer...':
    'p. ej., Eres un revisor de código experto...',
  'System prompt cannot be empty.':
    'El prompt del sistema no puede estar vacío.',
  'Describe when and how this subagent should be used.':
    'Describe cuándo y cómo debe usarse este subagente.',
  'e.g., Reviews code for best practices and potential bugs.':
    'p. ej., Revisa código en busca de buenas prácticas y posibles errores.',
  'Description cannot be empty.': 'La descripción no puede estar vacía.',
  'Failed to launch editor: {{error}}': 'No se pudo abrir el editor: {{error}}',
  'Failed to save and edit subagent: {{error}}':
    'No se pudo guardar y editar el subagente: {{error}}',
  'Manage Extensions': 'Gestionar extensiones',
  'Extension Details': 'Detalles de la extensión',
  'View Extension': 'Ver extensión',
  'Update Extension': 'Actualizar extensión',
  'Disable Extension': 'Desactivar extensión',
  'Enable Extension': 'Activar extensión',
  'Uninstall Extension': 'Desinstalar extensión',
  'Select Scope': 'Seleccionar ámbito',
  'User Scope': 'Ámbito de usuario',
  'Workspace Scope': 'Ámbito del espacio de trabajo',
  'No extensions found.': 'No se encontraron extensiones.',
  'Updating...': 'Actualizando...',
  Unknown: 'Desconocido',
  Error: 'Error',
  'Stopped because': 'Detenido porque',
  'Version:': 'Versión:',
  'Status:': 'Estado:',
  'Key:': 'Clave:',
  'Mute:': 'Silencio:',
  'Health:': 'Salud:',
  'Are you sure you want to uninstall extension "{{name}}"?':
    '¿Seguro que quieres desinstalar la extensión "{{name}}"?',
  'This action cannot be undone.': 'Esta acción no se puede deshacer.',
  'Extension "{{name}}" updated successfully.':
    'Extensión "{{name}}" actualizada correctamente.',
  'Name:': 'Nombre:',
  'MCP Servers:': 'Servidores MCP:',
  'Settings:': 'Ajustes:',
  active: 'activo',
  disabled: 'desactivado',
  enabled: 'activado',
  'disabled (bare mode)': 'desactivado (modo mínimo)',
  'disabled (safe mode)': 'desactivado (modo seguro)',
  'disabled (disableAllHooks)': 'desactivado (disableAllHooks)',
  'disabled (not approved)': 'desactivado (no aprobado)',
  'disabled (rejected)': 'desactivado (rechazado)',
  'disabled (folder not trusted)': 'desactivado (carpeta no de confianza)',
  'disabled (persistently disabled in settings)':
    'desactivado (desactivado de forma persistente en ajustes)',
  'disabled (turned off for this session)':
    'desactivado (apagado en esta sesión)',
  'disabled (auto-muted after repeated failures)':
    'desactivado (silenciado automáticamente tras fallos repetidos)',
  'View Details': 'Ver detalles',
  'Update failed:': 'Error al actualizar:',
  'Updating {{name}}...': 'Actualizando {{name}}...',
  'Update complete!': '¡Actualización completada!',
  'User (global)': 'Usuario (global)',
  'Workspace (project-specific)':
    'Espacio de trabajo (específico del proyecto)',
  'Disable "{{name}}" - Select Scope':
    'Desactivar "{{name}}" - Seleccionar ámbito',
  'Enable "{{name}}" - Select Scope': 'Activar "{{name}}" - Seleccionar ámbito',
  'No extension selected': 'Ninguna extensión seleccionada',
  '{{count}} extensions installed': '{{count}} extensiones instaladas',
  "Use '/extensions install' to install your first extension.":
    "Usa '/extensions install' para instalar tu primera extensión.",
  'up to date': 'actualizado',
  'update available': 'actualización disponible',
  'checking...': 'comprobando...',
  'not updatable': 'no actualizable',
  error: 'error',
  'View and edit Qwen Code settings': 'Ver y editar los ajustes de Qwen Code',
  Settings: 'Ajustes',
  'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.':
    'Para ver los cambios hay que reiniciar Qwen Code. Pulsa r para salir y aplicar los cambios ahora.',
  'Tool Mode': 'Modo de herramientas',
  'Call tools directly, run each exec in a fresh JavaScript sandbox, or keep JavaScript bindings across exec calls in the main session. Safe and bare modes use direct tools.':
    'Llamar a las herramientas directamente, ejecutar cada exec en un sandbox de JavaScript nuevo, o conservar los bindings de JavaScript entre llamadas exec en la sesión principal. Los modos seguro y mínimo usan herramientas directas.',
  Direct: 'Directo',
  'Code Mode': 'Modo código',
  'Persistent REPL': 'REPL persistente',
  'Mods (Experimental)': 'Mods (experimental)',
  'Enable experimental Mods from enabled extensions in trusted local terminal, headless and ACP sessions. Restart required.':
    'Activar Mods experimentales de extensiones habilitadas en sesiones locales de confianza, headless y ACP. Requiere reinicio.',
  'Vim Mode': 'Modo Vim',
  'Attribution: commit': 'Atribución: commit',
  'Terminal Bell Notification': 'Notificación con campana del terminal',
  'Enable Usage Statistics': 'Activar estadísticas de uso',
  Theme: 'Tema',
  'Preferred Editor': 'Editor preferido',
  'Auto-connect to IDE': 'Conectar automáticamente al IDE',
  'Debug Keystroke Logging': 'Registro de depuración de pulsaciones',
  'Language: UI': 'Idioma: IU',
  'Language: Model': 'Idioma: modelo',
  'Language: Display Translation': 'Idioma: traducción de pantalla',
  'Output Format': 'Formato de salida',
  'Hide Window Title': 'Ocultar título de ventana',
  'Show Status in Title': 'Mostrar estado en el título',
  'Hide Tips': 'Ocultar consejos',
  'Show Tool Call Arguments': 'Mostrar argumentos de llamadas a herramientas',
  'Show Line Numbers in Code': 'Mostrar números de línea en el código',
  'Show Citations': 'Mostrar citas',
  'Custom Witty Phrases': 'Frases ingeniosas personalizadas',
  'Show Welcome Back Dialog': 'Mostrar diálogo de bienvenida',
  'Enable User Feedback': 'Activar comentarios del usuario',
  'How is Qwen doing this session? (optional)':
    '¿Cómo va Qwen en esta sesión? (opcional)',
  Bad: 'Mal',
  Fine: 'Regular',
  Good: 'Bien',
  Dismiss: 'Descartar',
  'Screen Reader Mode': 'Modo lector de pantalla',
  'Max Session Turns': 'Máximo de turnos de sesión',
  'Skip Next Speaker Check': 'Omitir comprobación del siguiente hablante',
  'Skip Startup Context': 'Omitir contexto de inicio',
  'Enable OpenAI Logging': 'Activar registro de OpenAI',
  'OpenAI Logging Directory': 'Directorio de registro de OpenAI',
  Timeout: 'Tiempo de espera',
  'Max Retries': 'Máximo de reintentos',
  'Load Memory From Include Directories':
    'Cargar memoria desde directorios incluidos',
  'Respect .gitignore': 'Respetar .gitignore',
  'Respect .qwenignore': 'Respetar .qwenignore',
  'Enable Recursive File Search': 'Activar búsqueda recursiva de archivos',
  'Interactive Shell (PTY)': 'Shell interactivo (PTY)',
  'Show Color': 'Mostrar color',
  'Auto Accept': 'Aceptación automática',
  'Use Ripgrep': 'Usar Ripgrep',
  'Use Builtin Ripgrep': 'Usar Ripgrep integrado',
  'Tool Output Truncation Threshold':
    'Umbral de truncado de salida de herramientas',
  'Tool Output Truncation Lines':
    'Líneas de truncado de salida de herramientas',
  'Folder Trust': 'Confianza de carpeta',
  'Tool Schema Compliance': 'Cumplimiento del esquema de herramientas',
  Unset: 'Sin definir',
  'Auto (detect from system)': 'Auto (detectar del sistema)',
  'Auto (follow user input)': 'Auto (seguir la entrada del usuario)',
  'Auto (detect terminal theme)': 'Auto (detectar tema del terminal)',
  Auto: 'Auto',
  Text: 'Texto',
  JSON: 'JSON',
  Plan: 'Plan',
  'Ask permissions': 'Pedir permisos',
  'Auto Edit': 'Edición automática',
  YOLO: 'YOLO',
  'toggle vim mode on/off': 'activar o desactivar el modo vim',
  'Show usage statistics dashboard.':
    'Mostrar el panel de estadísticas de uso.',
  'Show model-specific usage statistics.':
    'Mostrar estadísticas de uso por modelo.',
  'Show tool-specific usage statistics.':
    'Mostrar estadísticas de uso por herramienta.',
  'Show skill-specific usage statistics.':
    'Mostrar estadísticas de uso por habilidad.',
  'Show daily token usage statistics.':
    'Mostrar estadísticas diarias de uso de tokens.',
  'Show monthly token usage statistics.':
    'Mostrar estadísticas mensuales de uso de tokens.',
  'Export token usage statistics to CSV or JSON.':
    'Exportar estadísticas de uso de tokens a CSV o JSON.',
  'No usage data.': 'No hay datos de uso.',
  '{{label}}: {{tokens}} tokens ({{requests}} requests)':
    '{{label}}: {{tokens}} tokens ({{requests}} peticiones)',
  'Daily token usage for {{value}}': 'Uso diario de tokens de {{value}}',
  'Monthly token usage for {{value}}': 'Uso mensual de tokens de {{value}}',
  'Total: {{tokens}} tokens': 'Total: {{tokens}} tokens',
  'Requests: {{requests}}': 'Peticiones: {{requests}}',
  'Breakdown:': 'Desglose:',
  'Input: {{tokens}}': 'Entrada: {{tokens}}',
  'Output: {{tokens}}': 'Salida: {{tokens}}',
  'Cached (included in Input): {{tokens}}':
    'En caché (incluido en Entrada): {{tokens}}',
  'Thoughts: {{tokens}}': 'Pensamientos: {{tokens}}',
  'By model:': 'Por modelo:',
  'By auth type:': 'Por tipo de autenticación:',
  'By model/auth type:': 'Por modelo/tipo de autenticación:',
  'By source:': 'Por origen:',
  'Failed to load token usage stats: {{error}}':
    'No se pudieron cargar las estadísticas de uso de tokens: {{error}}',
  'Expected --format csv or --format json.':
    'Se esperaba --format csv o --format json.',
  'Expected a file path after --output.':
    'Se esperaba una ruta de archivo después de --output.',
  'Unexpected argument: {{argument}}': 'Argumento inesperado: {{argument}}',
  'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]':
    'Uso: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
  'Token usage export path must be within the project working directory.':
    'La ruta de exportación de uso de tokens debe estar dentro del directorio de trabajo del proyecto.',
  'Export target does not exist: {{path}}':
    'El destino de exportación no existe: {{path}}',
  'Cannot resolve export path within the working directory.':
    'No se puede resolver la ruta de exportación dentro del directorio de trabajo.',
  'Could not create a temporary export file.':
    'No se pudo crear un archivo temporal de exportación.',
  'Token usage exported to {{format}}: {{path}}':
    'Uso de tokens exportado a {{format}}: {{path}}',
  'Failed to export token usage stats: {{error}}':
    'No se pudieron exportar las estadísticas de uso de tokens: {{error}}',
  'Unclosed quote in arguments.': 'Comilla sin cerrar en los argumentos.',
  'Note: generation timing (TTFT/TPS) belongs to generation metrics.':
    'Nota: los tiempos de generación (TTFT/TPS) pertenecen a las métricas de generación.',
  'exit the cli': 'salir de la CLI',
  'Manage workspace directories':
    'Gestionar directorios del espacio de trabajo',
  'Add directories to the workspace. Use comma to separate multiple paths':
    'Añadir directorios al espacio de trabajo. Usa comas para separar varias rutas',
  'Show all directories in the workspace':
    'Mostrar todos los directorios del espacio de trabajo',
  'set external editor preference': 'establecer el editor externo preferido',
  'Select Editor': 'Seleccionar editor',
  'Editor Preference': 'Preferencia de editor',
  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.':
    'Estos editores están admitidos. Ten en cuenta que algunos no se pueden usar en modo sandbox.',
  'Your preferred editor is:': 'Tu editor preferido es:',
  'Manage extensions': 'Gestionar extensiones',
  'Manage installed extensions': 'Gestionar extensiones instaladas',
  'Disable an extension': 'Desactivar una extensión',
  'Enable an extension': 'Activar una extensión',
  'Install an extension from a git repo or local path':
    'Instalar una extensión desde un repositorio git o una ruta local',
  'Uninstall an extension': 'Desinstalar una extensión',
  'No extensions installed.': 'No hay extensiones instaladas.',
  'Extension "{{name}}" not found.': 'No se encontró la extensión "{{name}}".',
  'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).':
    'El ámbito para instalar la extensión: "user" (global, predeterminado) o "project" (solo el espacio de trabajo actual).',
  'Extension "{{name}}" installed successfully and enabled for the current workspace.':
    'Extensión "{{name}}" instalada correctamente y activada para el espacio de trabajo actual.',
  'Marketplace "{{name}}" not found.':
    'No se encontró el marketplace "{{name}}".',
  'No marketplace sources added yet.':
    'Aún no hay orígenes de marketplace añadidos.',
  'No marketplaces added yet.': 'Aún no hay marketplaces añadidos.',
  'Adds a marketplace source (Claude format).':
    'Añade un origen de marketplace (formato Claude).',
  'The marketplace source to add: owner/repo (GitHub), a git or https URL, or a local path.':
    'El origen del marketplace a añadir: owner/repo (GitHub), una URL git o https, o una ruta local.',
  'Removes a marketplace source.': 'Quita un origen de marketplace.',
  'The name of the marketplace to remove.':
    'El nombre del marketplace a quitar.',
  'Lists configured marketplace sources.':
    'Lista los orígenes de marketplace configurados.',
  'Re-fetches a marketplace source and its plugin listing.':
    'Vuelve a obtener un origen de marketplace y su lista de plugins.',
  'The name of the marketplace to update.':
    'El nombre del marketplace a actualizar.',
  'Manage marketplace sources for discovering extensions.':
    'Gestionar orígenes de marketplace para descubrir extensiones.',
  'You need at least one command before continuing.':
    'Necesitas al menos un comando antes de continuar.',
  'No extensions to update.': 'No hay extensiones que actualizar.',
  'Usage: /extensions install <source>': 'Uso: /extensions install <source>',
  'Installing extension from "{{source}}"...':
    'Instalando extensión desde "{{source}}"...',
  'Extension "{{name}}" installed successfully.':
    'Extensión "{{name}}" instalada correctamente.',
  'Failed to install extension from "{{source}}": {{error}}':
    'No se pudo instalar la extensión desde "{{source}}": {{error}}',
  'Do you want to continue? [Y/n]: ': '¿Quieres continuar? [Y/n]: ',
  'Do you want to continue?': '¿Quieres continuar?',
  'Installing extension "{{name}}".': 'Instalando la extensión "{{name}}".',
  '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**':
    '**Las extensiones pueden introducir un comportamiento inesperado. Asegúrate de haber investigado el origen de la extensión y de confiar en el autor.**',
  'This extension will run the following MCP servers:':
    'Esta extensión ejecutará los siguientes servidores MCP:',
  local: 'local',
  remote: 'remoto',
  'This extension will add the following commands: {{commands}}.':
    'Esta extensión añadirá los siguientes comandos: {{commands}}.',
  'This extension will append info to your QWEN.md context using {{fileName}}':
    'Esta extensión añadirá información al contexto de tu QWEN.md usando {{fileName}}',
  'This extension will install the following skills:':
    'Esta extensión instalará las siguientes habilidades:',
  'This extension will install the following subagents:':
    'Esta extensión instalará los siguientes subagentes:',
  'This extension will install the following workflows (JavaScript scripts that can start subagents):':
    'Esta extensión instalará los siguientes flujos de trabajo (scripts de JavaScript que pueden iniciar subagentes):',
  'These workflow scripts changed since the installed version: {{names}}.':
    'Estos scripts de flujo de trabajo cambiaron desde la versión instalada: {{names}}.',
  'Installation cancelled for "{{name}}".':
    'Instalación cancelada para "{{name}}".',
  'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.':
    'Estás instalando una extensión desde {{originSource}}. Algunas funciones pueden no funcionar perfectamente con Qwen Code.',
  '--ref and --auto-update are not applicable for marketplace extensions.':
    '--ref y --auto-update no se aplican a extensiones de marketplace.',
  'Extension "{{name}}" installed successfully and enabled.':
    'Extensión "{{name}}" instalada correctamente y activada.',
  'The github URL, local path, or marketplace source (marketplace-url:plugin-name) of the extension to install.':
    'La URL de GitHub, ruta local u origen de marketplace (marketplace-url:plugin-name) de la extensión a instalar.',
  'The git ref to install from.': 'La referencia git desde la que instalar.',
  '--registry is only applicable for npm extensions.':
    '--registry solo se aplica a extensiones npm.',
  'Custom npm registry URL (only for npm extensions).':
    'URL de registro npm personalizada (solo para extensiones npm).',
  '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).':
    '--ref no se aplica a extensiones npm. Usa el sufijo @version (p. ej. @scope/package@1.2.0).',
  'Installs an extension from a git repository URL, local path, scoped npm package (@scope/name), or claude marketplace (marketplace-url:plugin-name).':
    'Instala una extensión desde una URL de repositorio git, ruta local, paquete npm con ámbito (@scope/name) o marketplace de Claude (marketplace-url:plugin-name).',
  Description: 'Descripción',
  'Delete Session': 'Eliminar sesión',
  'Enable auto-update for this extension.':
    'Activar la actualización automática de esta extensión.',
  'Enable pre-release versions for this extension.':
    'Activar versiones preliminares de esta extensión.',
  'Acknowledge the security risks of installing an extension and skip the confirmation prompt.':
    'Aceptar los riesgos de seguridad de instalar una extensión y omitir la confirmación.',
  'The source argument must be provided.':
    'Hay que indicar el argumento de origen.',
  'Extension "{{name}}" successfully uninstalled.':
    'Extensión "{{name}}" desinstalada correctamente.',
  'Uninstalls an extension.': 'Desinstala una extensión.',
  'The name or source path of the extension to uninstall.':
    'El nombre o la ruta de origen de la extensión a desinstalar.',
  'Please include the name of the extension to uninstall as a positional argument.':
    'Incluye el nombre de la extensión a desinstalar como argumento posicional.',
  'Enables an extension.': 'Activa una extensión.',
  'The name of the extension to enable.':
    'El nombre de la extensión a activar.',
  'The scope to enable the extension in. If not set, will be enabled in all scopes.':
    'El ámbito en el que activar la extensión. Si no se indica, se activará en todos los ámbitos.',
  'Extension "{{name}}" successfully enabled for scope "{{scope}}".':
    'Extensión "{{name}}" activada correctamente para el ámbito "{{scope}}".',
  'Extension "{{name}}" successfully enabled in all scopes.':
    'Extensión "{{name}}" activada correctamente en todos los ámbitos.',
  'Invalid scope: {{scope}}. Please use one of {{scopes}}.':
    'Ámbito no válido: {{scope}}. Usa uno de {{scopes}}.',
  'Disables an extension.': 'Desactiva una extensión.',
  'The name of the extension to disable.':
    'El nombre de la extensión a desactivar.',
  'The scope to disable the extension in.':
    'El ámbito en el que desactivar la extensión.',
  'Extension "{{name}}" successfully disabled for scope "{{scope}}".':
    'Extensión "{{name}}" desactivada correctamente para el ámbito "{{scope}}".',
  'Extension "{{name}}" successfully updated: {{oldVersion}} → {{newVersion}}.':
    'Extensión "{{name}}" actualizada correctamente: {{oldVersion}} → {{newVersion}}.',
  'Unable to install extension "{{name}}" due to missing install metadata':
    'No se puede instalar la extensión "{{name}}" porque faltan metadatos de instalación',
  'Extension "{{name}}" is already up to date.':
    'La extensión "{{name}}" ya está actualizada.',
  'Updates all extensions or a named extension to the latest version.':
    'Actualiza todas las extensiones o una extensión con nombre a la última versión.',
  'Update all extensions.': 'Actualizar todas las extensiones.',
  'The name of the extension to update.':
    'El nombre de la extensión a actualizar.',
  'Either an extension name or --all must be provided':
    'Hay que indicar un nombre de extensión o --all',
  'List installed extensions': 'Listar extensiones instaladas',
  'Lists installed extensions.': 'Lista las extensiones instaladas.',
  'Path:': 'Ruta:',
  'Source:': 'Origen:',
  'Type:': 'Tipo:',
  'Ref:': 'Ref:',
  'Release tag:': 'Etiqueta de versión:',
  'Enabled (User):': 'Activada (usuario):',
  'Enabled (Workspace):': 'Activada (espacio de trabajo):',
  'Workspaces:': 'Espacios de trabajo:',
  'Include versioned extensions bound only to other workspaces.':
    'Incluir extensiones versionadas vinculadas solo a otros espacios de trabajo.',
  'No extensions active in this workspace. Use --all to see all installed versions.':
    'No hay extensiones activas en este espacio de trabajo. Usa --all para ver todas las versiones instaladas.',
  'Removes unreferenced versioned extensions.':
    'Elimina extensiones versionadas sin referencias.',
  'Checks the Mod in a local extension and lists what runs in Qwen Code.':
    'Comprueba el Mod de una extensión local y muestra qué funciona en Qwen Code.',
  'The directory of the extension.': 'El directorio de la extensión.',
  'Show what would be pruned without modifying disk or store state.':
    'Mostrar lo que se eliminaría sin modificar el disco ni el estado del almacén.',
  'Drop version bindings whose workspace directory no longer exists on disk before pruning.':
    'Quitar vínculos de versión cuyo directorio de espacio de trabajo ya no existe en disco antes de limpiar.',
  'No unused extension versions to prune.':
    'No hay versiones de extensión sin usar que limpiar.',
  'Would prune {{count}} stale workspace reference(s).':
    'Se eliminarían {{count}} referencia(s) obsoleta(s) de espacio de trabajo.',
  'Pruned {{count}} stale workspace reference(s).':
    'Se eliminaron {{count}} referencia(s) obsoleta(s) de espacio de trabajo.',
  'Would prune {{name}} ({{slot}}) at {{directory}}':
    'Se eliminaría {{name}} ({{slot}}) en {{directory}}',
  'Pruned {{name}} ({{slot}}) at {{directory}}':
    'Se eliminó {{name}} ({{slot}}) en {{directory}}',
  'Version slot shown by extensions list --all, or "primary" for the global install.':
    'Hueco de versión que muestra extensions list --all, o "primary" para la instalación global.',
  'Extension "{{name}}" matching slot "{{slot}}" not found.':
    'No se encontró la extensión "{{name}}" que coincida con el hueco "{{slot}}".',
  'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.':
    'Varias extensiones coinciden con "{{name}}" y el hueco "{{slot}}". Usa el nombre de la extensión.',
  'Install a new version of "{{name}}" with --scope workspace to switch this workspace to it.':
    'Instala una versión nueva de "{{name}}" con --scope workspace para cambiar este espacio de trabajo a ella.',
  'Context files:': 'Archivos de contexto:',
  'Skills:': 'Habilidades:',
  'Agents:': 'Agentes:',
  'Workflows:': 'Flujos de trabajo:',
  'MCP servers:': 'Servidores MCP:',
  'Link extension failed to install.':
    'No se pudo instalar la extensión vinculada.',
  'Extension "{{name}}" linked successfully and enabled.':
    'Extensión "{{name}}" vinculada correctamente y activada.',
  'Links an extension from a local path. Updates made to the local path will always be reflected.':
    'Vincula una extensión desde una ruta local. Los cambios en la ruta local se reflejarán siempre.',
  'The name of the extension to link.': 'El nombre de la extensión a vincular.',
  'Set a specific setting for an extension.':
    'Establecer un ajuste concreto de una extensión.',
  'Name of the extension to configure.': 'Nombre de la extensión a configurar.',
  'The setting to configure (name or env var).':
    'El ajuste a configurar (nombre o variable de entorno).',
  'The scope to set the setting in.':
    'El ámbito en el que establecer el ajuste.',
  'List all settings for an extension.':
    'Listar todos los ajustes de una extensión.',
  'Name of the extension.': 'Nombre de la extensión.',
  'Extension "{{name}}" has no settings to configure.':
    'La extensión "{{name}}" no tiene ajustes que configurar.',
  'Settings for "{{name}}":': 'Ajustes de "{{name}}":',
  '(workspace)': '(espacio de trabajo)',
  '(workspace default)': '(predeterminado del espacio de trabajo)',
  '(user)': '(usuario)',
  '[not set]': '[sin definir]',
  '[value stored in keychain]': '[valor guardado en el llavero]',
  'Value:': 'Valor:',
  'Manage extension settings': 'Gestionar ajustes de extensiones',
  'Manage extension settings.': 'Gestionar ajustes de extensiones.',
  'You need to specify a command (set or list).':
    'Debes indicar un comando (set o list).',
  'No plugins available in this marketplace.':
    'No hay plugins disponibles en este marketplace.',
  'Select a plugin to install from marketplace "{{name}}":':
    'Selecciona un plugin para instalar desde el marketplace "{{name}}":',
  'Plugin selection cancelled.': 'Selección de plugin cancelada.',
  'Select a plugin from "{{name}}"': 'Seleccionar un plugin de "{{name}}"',
  'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel':
    'Usa ↑↓ o j/k para navegar, Enter para seleccionar, Escape para cancelar',
  '{{count}} more above': '{{count}} más arriba',
  '{{count}} more below': '{{count}} más abajo',
  'manage IDE integration': 'gestionar la integración con el IDE',
  'check status of IDE integration':
    'comprobar el estado de la integración con el IDE',
  'install required IDE companion for {{ideName}}':
    'instalar el complemento de IDE necesario para {{ideName}}',
  'enable IDE integration': 'activar la integración con el IDE',
  'disable IDE integration': 'desactivar la integración con el IDE',
  'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.':
    'La integración con el IDE no está admitida en tu entorno actual. Para usar esta función, ejecuta Qwen Code en uno de estos IDE: VS Code o forks de VS Code.',
  'Set up GitHub Actions': 'Configurar GitHub Actions',
  'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)':
    'Configurar atajos del terminal para entrada multilínea (VS Code, Cursor, Windsurf, Trae)',
  'Please restart your terminal for the changes to take effect.':
    'Reinicia el terminal para que los cambios surtan efecto.',
  'Failed to configure terminal: {{error}}':
    'No se pudo configurar el terminal: {{error}}',
  'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.':
    'No se pudo determinar la ruta de configuración de {{terminalName}} en Windows: la variable de entorno APPDATA no está definida.',
  '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.':
    '{{terminalName}} keybindings.json existe pero no es un array JSON válido. Corrige el archivo a mano o elimínalo para permitir la configuración automática.',
  'File: {{file}}': 'Archivo: {{file}}',
  'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.':
    'No se pudo analizar {{terminalName}} keybindings.json. El archivo contiene JSON no válido. Corrige el archivo a mano o elimínalo para permitir la configuración automática.',
  'Error: {{error}}': 'Error: {{error}}',
  'Shift+Enter binding already exists': 'El atajo Shift+Enter ya existe',
  'Ctrl+Enter binding already exists': 'El atajo Ctrl+Enter ya existe',
  'Existing keybindings detected. Will not modify to avoid conflicts.':
    'Se detectaron atajos existentes. No se modificarán para evitar conflictos.',
  'Please check and modify manually if needed: {{file}}':
    'Revisa y modifica a mano si hace falta: {{file}}',
  'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.':
    'Se añadieron los atajos Shift+Enter y Ctrl+Enter a {{terminalName}}.',
  'Modified: {{file}}': 'Modificado: {{file}}',
  '{{terminalName}} keybindings already configured.':
    'Los atajos de {{terminalName}} ya están configurados.',
  'Failed to configure {{terminalName}}.':
    'No se pudo configurar {{terminalName}}.',
  'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).':
    'Tu terminal ya está configurado para una experiencia óptima con entrada multilínea (Shift+Enter y Ctrl+Enter).',
  'Manage Qwen Code hooks': 'Gestionar hooks de Qwen Code',
  'List all configured hooks': 'Listar todos los hooks configurados',
  'No hooks were loaded.': 'No se cargó ningún hook.',
  'skipped (invalid args)': 'omitido (argumentos no válidos)',
  Hooks: 'Hooks',
  'A hook stopped the turn: {{reason}}': 'Un hook detuvo el turno: {{reason}}',
  'Loading hooks...': 'Cargando hooks...',
  'Error loading hooks:': 'Error al cargar hooks:',
  'Press Escape to close': 'Pulsa Escape para cerrar',
  'Press Escape, Ctrl+C, or Ctrl+D to cancel':
    'Pulsa Escape, Ctrl+C o Ctrl+D para cancelar',
  'Press Space, Enter, or Escape to dismiss':
    'Pulsa Espacio, Enter o Escape para descartar',
  'No hook selected': 'Ningún hook seleccionado',
  'No hook events found.': 'No se encontraron eventos de hook.',
  '{{count}} hook configured': '{{count}} hook configurado',
  '{{count}} hooks configured': '{{count}} hooks configurados',
  'Reopen this menu to reload hook definitions.':
    'Vuelve a abrir este menú para recargar las definiciones de hooks.',
  'Hook controls and HTTP security settings require a restart.':
    'Los controles de hooks y los ajustes de seguridad HTTP requieren un reinicio.',
  'Failed to reload hook definitions: {{error}}':
    'No se pudieron recargar las definiciones de hooks: {{error}}',
  'Enter to select · Esc to cancel':
    'Enter para seleccionar · Esc para cancelar',
  'Exit codes:': 'Códigos de salida:',
  'Configured hooks:': 'Hooks configurados:',
  'No hooks configured for this event.':
    'No hay hooks configurados para este evento.',
  'To add hooks, edit settings.json directly or ask Qwen.':
    'Para añadir hooks, edita settings.json directamente o pide ayuda a Qwen.',
  'Enter to select · Esc to go back':
    'Enter para seleccionar · Esc para volver',
  'Hook details': 'Detalles del hook',
  'Event:': 'Evento:',
  'Extension:': 'Extensión:',
  'Desc:': 'Desc.:',
  'No hook config selected': 'Ninguna configuración de hook seleccionada',
  'To modify or remove this hook, edit settings.json directly or ask Qwen to help.':
    'Para modificar o quitar este hook, edita settings.json directamente o pide ayuda a Qwen.',
  'Safe mode is on, so no hooks run in this session.':
    'El modo seguro está activo, así que no se ejecuta ningún hook en esta sesión.',
  'Bare mode is on, so no hooks run in this session.':
    'El modo mínimo está activo, así que no se ejecuta ningún hook en esta sesión.',
  'All hooks are disabled by the disableAllHooks setting.':
    'Todos los hooks están desactivados por el ajuste disableAllHooks.',
  'Timeout:': 'Tiempo de espera:',
  'Status message:': 'Mensaje de estado:',
  'Condition:': 'Condición:',
  'Options:': 'Opciones:',
  'Skill:': 'Habilidad:',
  'runs in background': 'se ejecuta en segundo plano',
  'runs once': 'se ejecuta una vez',
  sequential: 'secuencial',
  'Hook Configuration - Disabled': 'Configuración de hooks - Desactivada',
  'All hooks are currently disabled. You have {{count}} that are not running.':
    'Todos los hooks están desactivados. Tienes {{count}} que no se están ejecutando.',
  '{{count}} configured hook': '{{count}} hook configurado',
  '{{count}} configured hooks': '{{count}} hooks configurados',
  'When hooks are disabled:': 'Cuando los hooks están desactivados:',
  'No hook commands will execute': 'No se ejecutará ningún comando de hook',
  'StatusLine will not be displayed': 'No se mostrará la StatusLine',
  'Tool operations will proceed without hook validation':
    'Las operaciones de herramientas continuarán sin validación de hooks',
  'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.':
    'Para volver a activar los hooks, quita "disableAllHooks" de settings.json o pide ayuda a Qwen Code.',
  Project: 'Proyecto',
  User: 'Usuario',
  Skill: 'Habilidad',
  System: 'Sistema',
  Extension: 'Extensión',
  'Local Settings': 'Ajustes locales',
  'User Settings': 'Ajustes de usuario',
  'System Settings': 'Ajustes del sistema',
  Extensions: 'Extensiones',
  'Session (temporary)': 'Sesión (temporal)',
  'Before tool execution': 'Antes de ejecutar una herramienta',
  'After tool execution': 'Después de ejecutar una herramienta',
  'After tool execution fails':
    'Después de que falle la ejecución de una herramienta',
  'When notifications are sent': 'Cuando se envían notificaciones',
  'When the user submits a prompt': 'Cuando el usuario envía un prompt',
  'When a slash command expands into a prompt':
    'Cuando un comando de barra se expande a un prompt',
  'When a new session is started': 'Cuando se inicia una sesión nueva',
  'Right before Qwen Code concludes its response':
    'Justo antes de que Qwen Code concluya su respuesta',
  'When a subagent (Agent tool call) is started':
    'Cuando se inicia un subagente (llamada a la herramienta Agent)',
  'Right before a subagent concludes its response':
    'Justo antes de que un subagente concluya su respuesta',
  'Before conversation compaction': 'Antes de compactar la conversación',
  'When a session is ending': 'Cuando termina una sesión',
  'When a permission dialog is displayed':
    'Cuando se muestra un diálogo de permisos',
  'When a new todo item is created': 'Cuando se crea un elemento de tareas',
  'When a todo item is marked as completed':
    'Cuando un elemento de tareas se marca como completado',
  'Input to command is JSON of tool call arguments.':
    'La entrada del comando es JSON de los argumentos de la llamada a la herramienta.',
  'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).':
    'La entrada del comando es JSON con los campos "inputs" (argumentos de la llamada) y "response" (respuesta de la llamada).',
  'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.':
    'La entrada del comando es JSON con tool_name, tool_input, tool_use_id, error, error_type, is_interrupt e is_timeout.',
  'Input to command is JSON with notification message and type.':
    'La entrada del comando es JSON con el mensaje y el tipo de notificación.',
  'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).':
    'La entrada del comando es JSON con "prompt" (el prompt actual vinculado al modelo) y "submitted_prompt" opcional (la proyección de texto capturada en un límite de envío admitido).',
  'Input to command is JSON with command_name, command_args, and expanded prompt text.':
    'La entrada del comando es JSON con command_name, command_args y el texto del prompt expandido.',
  'Input to command is JSON with session start source.':
    'La entrada del comando es JSON con el origen de inicio de sesión.',
  'Input to command is JSON with session end reason.':
    'La entrada del comando es JSON con el motivo de fin de sesión.',
  'Input to command is JSON with agent_id and agent_type.':
    'La entrada del comando es JSON con agent_id y agent_type.',
  'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.':
    'La entrada del comando es JSON con agent_id, agent_type y agent_transcript_path.',
  'Input to command is JSON with compaction details.':
    'La entrada del comando es JSON con detalles de compactación.',
  'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.':
    'La entrada del comando es JSON con tool_name, tool_input y tool_use_id. La salida es JSON con hookSpecificOutput que contiene la decisión de permitir o denegar.',
  'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'La entrada del comando es JSON con todo_id, todo_content, todo_status, all_todos y phase. En validación, la salida es JSON con decision (allow/block/deny) y reason. En postWrite, block/deny se ignora.',
  'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    'La entrada del comando es JSON con todo_id, todo_content, previous_status, all_todos y phase. En validación, la salida es JSON con decision (allow/block/deny) y reason. En postWrite, block/deny se ignora.',
  'stdout/stderr not shown': 'stdout/stderr no se muestran',
  'show stderr to model and continue conversation':
    'mostrar stderr al modelo y continuar la conversación',
  'show stderr to user only': 'mostrar stderr solo al usuario',
  'stdout shown in transcript mode (ctrl+o)':
    'stdout se muestra en modo transcripción (ctrl+o)',
  'show stderr to model immediately': 'mostrar stderr al modelo de inmediato',
  'show stderr to user only but continue with tool call':
    'mostrar stderr solo al usuario pero continuar con la llamada a la herramienta',
  'block processing, erase original prompt, and show stderr to user only':
    'bloquear el procesamiento, borrar el prompt original y mostrar stderr solo al usuario',
  'block expanded prompt submission and show stderr to user only':
    'bloquear el envío del prompt expandido y mostrar stderr solo al usuario',
  'stdout shown to Qwen': 'stdout se muestra a Qwen',
  'show stderr to user only (blocking errors ignored)':
    'mostrar stderr solo al usuario (se ignoran errores de bloqueo)',
  'command completes successfully': 'el comando termina correctamente',
  'stdout shown to subagent': 'stdout se muestra al subagente',
  'show stderr to subagent and continue having it run':
    'mostrar stderr al subagente y dejar que siga ejecutándose',
  'stdout appended as custom compact instructions':
    'stdout se añade como instrucciones de compactación personalizadas',
  'block compaction': 'bloquear la compactación',
  'show stderr to user only but continue with compaction':
    'mostrar stderr solo al usuario pero continuar con la compactación',
  'use hook decision if provided':
    'usar la decisión del hook si se proporciona',
  'allow todo creation': 'permitir crear el elemento de tareas',
  'block todo creation and show reason to model':
    'bloquear la creación del elemento de tareas y mostrar el motivo al modelo',
  'allow todo completion': 'permitir completar el elemento de tareas',
  'block todo completion and show reason to model':
    'bloquear completar el elemento de tareas y mostrar el motivo al modelo',
  'Config not loaded.': 'Configuración no cargada.',
  'Hooks are not enabled. Enable hooks in settings to use this feature.':
    'Los hooks no están activados. Actívalos en ajustes para usar esta función.',
  'Export current session message history to a file':
    'Exportar el historial de mensajes de la sesión actual a un archivo',
  'Export session to HTML format': 'Exportar la sesión a formato HTML',
  'Export session to JSON format': 'Exportar la sesión a formato JSON',
  'Export session to JSONL format (one message per line)':
    'Exportar la sesión a formato JSONL (un mensaje por línea)',
  'Export session to markdown format': 'Exportar la sesión a formato markdown',
  'generate personalized programming insights from your chat history':
    'generar ideas de programación personalizadas a partir del historial de chat',
  'Resume a previous session': 'Reanudar una sesión anterior',
  'Fork the current conversation into a new session':
    'Bifurcar la conversación actual a una sesión nueva',
  'Spawn a background agent that inherits the full conversation':
    'Lanzar un agente en segundo plano que hereda toda la conversación',
  'Please provide a directive. Usage: /fork <directive>':
    'Indica una directiva. Uso: /fork <directive>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'No se puede bifurcar mientras hay una respuesta o llamada a herramienta en curso. Espera a que termine o resuelve la llamada pendiente.',
  'Cannot fork before the first conversation turn.':
    'No se puede bifurcar antes del primer turno de conversación.',
  'The agent tool is unavailable; cannot fork.':
    'La herramienta de agente no está disponible; no se puede bifurcar.',
  'Failed to launch fork: {{error}}':
    'No se pudo lanzar la bifurcación: {{error}}',
  'the background agent could not be started.':
    'no se pudo iniciar el agente en segundo plano.',
  'User launched a background fork via /fork: {{directive}}':
    'El usuario lanzó una bifurcación en segundo plano con /fork: {{directive}}',
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.':
    'Bifurcado a un agente en segundo plano. Hereda esta conversación y se ejecuta sin bloquear — síguelo en el panel de tareas en segundo plano; avisará al terminar.',
  'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    'No se puede ramificar mientras hay una respuesta o llamada a herramienta en curso. Espera a que termine o resuelve la llamada pendiente.',
  'No conversation to branch.': 'No hay conversación que ramificar.',
  'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested':
    'Restaurar una llamada a herramienta. Esto restablecerá la conversación y el historial de archivos al estado en el que estaban cuando se sugirió la llamada',
  'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.':
    'No se pudo detectar el tipo de terminal. Terminales admitidos: VS Code, Cursor, Windsurf y Trae.',
  'Terminal "{{terminal}}" is not supported yet.':
    'El terminal "{{terminal}}" aún no está admitido.',
  'Set history to collapse by default when resuming a session':
    'Contraer el historial por defecto al reanudar una sesión',
  'Set history to expand by default when resuming a session':
    'Expandir el historial por defecto al reanudar una sesión',
  'Expand the currently collapsed history transcript':
    'Expandir la transcripción de historial contraída',
  'Control history display preferences and visibility':
    'Controlar las preferencias de visualización y visibilidad del historial',
  'History will be collapsed by default for future resumed sessions.':
    'El historial se contraerá por defecto en futuras sesiones reanudadas.',
  'History will be expanded by default for future resumed sessions.':
    'El historial se expandirá por defecto en futuras sesiones reanudadas.',
  'History is already expanded in this session.':
    'El historial ya está expandido en esta sesión.',
  'Usage: /history collapse-on-resume|expand-on-resume|expand-now':
    'Uso: /history collapse-on-resume|expand-on-resume|expand-now',
  'History collapsed: {{n}} messages hidden. Use /history expand-now to show.':
    'Historial contraído: {{n}} mensajes ocultos. Usa /history expand-now para mostrarlos.',
  'Invalid language. Available: {{options}}':
    'Idioma no válido. Disponibles: {{options}}',
  'Language subcommands do not accept additional arguments.':
    'Los subcomandos de idioma no aceptan argumentos adicionales.',
  'Current UI language: {{lang}}': 'Idioma actual de la IU: {{lang}}',
  'Current LLM output language: {{lang}}':
    'Idioma actual de salida del LLM: {{lang}}',
  'Set UI language': 'Establecer idioma de la IU',
  'Set LLM output language': 'Establecer idioma de salida del LLM',
  'Usage: /language ui [{{options}}]': 'Uso: /language ui [{{options}}]',
  'Usage: /language output <language>': 'Uso: /language output <language>',
  'Example: /language output 中文': 'Ejemplo: /language output 中文',
  'Example: /language output English': 'Ejemplo: /language output English',
  'Example: /language output 日本語': 'Ejemplo: /language output 日本語',
  'UI language changed to {{lang}}': 'Idioma de la IU cambiado a {{lang}}',
  'LLM output language set to {{lang}}':
    'Idioma de salida del LLM establecido en {{lang}}',
  'Please restart the application for the changes to take effect.':
    'Reinicia la aplicación para que los cambios surtan efecto.',
  'Failed to generate LLM output language rule file: {{error}}':
    'No se pudo generar el archivo de reglas de idioma de salida del LLM: {{error}}',
  'Invalid command. Available subcommands:':
    'Comando no válido. Subcomandos disponibles:',
  'Available subcommands:': 'Subcomandos disponibles:',
  'To request additional UI language packs, please open an issue on GitHub.':
    'Para solicitar más paquetes de idioma de la IU, abre una incidencia en GitHub.',
  'Available options:': 'Opciones disponibles:',
  'Set UI language to {{name}}': 'Establecer el idioma de la IU en {{name}}',
  'Tool Approval Mode': 'Modo de aprobación de herramientas',
  'Analyze only, do not modify files or execute commands':
    'Solo analizar, sin modificar archivos ni ejecutar comandos',
  'Require approval for file edits or shell commands':
    'Pedir aprobación para editar archivos o ejecutar comandos de shell',
  'Automatically approve file edits':
    'Aprobar automáticamente las ediciones de archivos',
  'Use classifier to automatically approve safe tool calls':
    'Usar un clasificador para aprobar automáticamente las llamadas seguras',
  'Automatically approve all tools':
    'Aprobar automáticamente todas las herramientas',
  'Workspace approval mode exists and takes priority. User-level change will have no effect.':
    'Existe un modo de aprobación del espacio de trabajo y tiene prioridad. El cambio a nivel de usuario no tendrá efecto.',
  'Apply To': 'Aplicar a',
  'Workspace Settings': 'Ajustes del espacio de trabajo',
  'Open auto-memory folder': 'Abrir la carpeta de memoria automática',
  'Auto-memory: {{status}}': 'Memoria automática: {{status}}',
  'Auto-dream: {{status}} · {{lastDream}} · /dream to run':
    'Sueño automático: {{status}} · {{lastDream}} · /dream para ejecutar',
  'Auto-skill: {{status}}': 'Habilidad automática: {{status}}',
  never: 'nunca',
  on: 'activado',
  off: 'desactivado',
  'Remove matching entries from managed auto-memory.':
    'Quitar entradas coincidentes de la memoria automática gestionada.',
  'Usage: /forget <memory text to remove>':
    'Uso: /forget <memory text to remove>',
  'No managed auto-memory entries matched: {{query}}':
    'Ninguna entrada de memoria automática gestionada coincidió: {{query}}',
  'Bind a GitHub pull request to this session':
    'Vincular un pull request de GitHub a esta sesión',
  'Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Uso: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'No PRs bound to this session.': 'No hay PR vinculados a esta sesión.',
  'Bound PRs: {{list}}': 'PR vinculados: {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Referencia de PR no válida. Uso: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.':
    'No se pudo resolver el PR #{{number}} con gh. Pasa la URL completa del PR.',
  'Bound PR #{{number}} to this session: {{url}}':
    'PR #{{number}} vinculado a esta sesión: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}':
    'El PR #{{number}} ya está vinculado a esta sesión: {{url}}',
  'Failed to bind PR #{{number}}.': 'No se pudo vincular el PR #{{number}}.',
  'Failed to bind PR #{{number}}: {{message}}':
    'No se pudo vincular el PR #{{number}}: {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}':
    'PR #{{number}} desvinculado de esta sesión: {{url}}',
  'PR #{{number}} is not bound to this session.':
    'El PR #{{number}} no está vinculado a esta sesión.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}':
    'El PR #{{number}} está vinculado a otra URL en esta sesión: {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}':
    'No se pudo desvincular el PR #{{number}}: {{message}}',
  'Could not read the PR bindings for this session.':
    'No se pudieron leer los vínculos de PR de esta sesión.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.':
    'GitHub CLI (gh) no está disponible o agotó el tiempo. Pasa la URL completa del PR para vincularlo sin él.',
  'Consolidate managed auto-memory topic files.':
    'Consolidar los archivos de temas de memoria automática gestionada.',
  'Import MCP servers from Claude configs':
    'Importar servidores MCP desde configuraciones de Claude',
  'Open MCP management dialog': 'Abrir el diálogo de gestión de MCP',
  'Could not retrieve tool registry.':
    'No se pudo obtener el registro de herramientas.',
  "Successfully authenticated and refreshed tools for '{{name}}'.":
    "Autenticación correcta y herramientas actualizadas para '{{name}}'.",
  "Re-discovering tools from '{{name}}'...":
    "Volviendo a descubrir herramientas de '{{name}}'...",
  "Discovered {{count}} tool(s) from '{{name}}'.":
    "Se descubrieron {{count}} herramienta(s) de '{{name}}'.",
  'Authentication complete. Returning to server details...':
    'Autenticación completada. Volviendo a los detalles del servidor...',
  'Authentication successful.': 'Autenticación correcta.',
  'Manage MCP servers': 'Gestionar servidores MCP',
  'Server Detail': 'Detalle del servidor',
  Tools: 'Herramientas',
  'Tool Detail': 'Detalle de la herramienta',
  'Loading...': 'Cargando...',
  'Unknown step': 'Paso desconocido',
  'Esc to back': 'Esc para volver',
  '↑↓ to navigate · Enter to select · Esc to close':
    '↑↓ para navegar · Enter para seleccionar · Esc para cerrar',
  '↑↓ to navigate · Enter to select · Esc to back':
    '↑↓ para navegar · Enter para seleccionar · Esc para volver',
  '↑↓ to navigate · Enter to confirm · Esc to back':
    '↑↓ para navegar · Enter para confirmar · Esc para volver',
  'User Settings (global)': 'Ajustes de usuario (global)',
  'Workspace Settings (project-specific)':
    'Ajustes del espacio de trabajo (específicos del proyecto)',
  'Disable server:': 'Desactivar servidor:',
  'Select where to add the server to the exclude list:':
    'Elige dónde añadir el servidor a la lista de exclusión:',
  'Press Enter to confirm, Esc to cancel':
    'Pulsa Enter para confirmar, Esc para cancelar',
  'View tools': 'Ver herramientas',
  'View resources': 'Ver recursos',
  Reconnect: 'Reconectar',
  Enable: 'Activar',
  Disable: 'Desactivar',
  Authenticate: 'Autenticar',
  'Re-authenticate': 'Volver a autenticar',
  'Clear Authentication': 'Borrar autenticación',
  'Server:': 'Servidor:',
  'Command:': 'Comando:',
  'Working Directory:': 'Directorio de trabajo:',
  'No server selected': 'Ningún servidor seleccionado',
  prompts: 'indicaciones',
  'Error:': 'Error:',
  tool: 'herramienta',
  tools: 'herramientas',
  resource: 'recurso',
  resources: 'recursos',
  connected: 'conectado',
  connecting: 'conectando',
  disconnected: 'desconectado',
  'needs authentication': 'necesita autenticación',
  'User MCPs': 'MCP de usuario',
  'Project MCPs': 'MCP de proyecto',
  'Extension MCPs': 'MCP de extensión',
  server: 'servidor',
  servers: 'servidores',
  'Add MCP servers to your settings to get started.':
    'Añade servidores MCP a tus ajustes para empezar.',
  'Run qwen --debug to see error logs':
    'Ejecuta qwen --debug para ver los registros de error',
  'OAuth Authentication': 'Autenticación OAuth',
  'Authenticating... Please complete the login in your browser.':
    'Autenticando... Completa el inicio de sesión en el navegador.',
  'Press c to copy the authorization URL to your clipboard.':
    'Pulsa c para copiar la URL de autorización al portapapeles.',
  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.':
    'Solicitud de copia enviada al terminal. Si el pegado está vacío, copia la URL de arriba a mano.',
  'Cannot write to terminal — copy the URL above manually.':
    'No se puede escribir en el terminal — copia la URL de arriba a mano.',
  'No tools available for this server.':
    'No hay herramientas disponibles para este servidor.',
  destructive: 'destructiva',
  'read-only': 'solo lectura',
  'open-world': 'mundo abierto',
  idempotent: 'idempotente',
  'Tools for {{serverName}}': 'Herramientas de {{serverName}}',
  '{{current}}/{{total}}': '{{current}}/{{total}}',
  required: 'obligatorio',
  Parameters: 'Parámetros',
  'No tool selected': 'Ninguna herramienta seleccionada',
  Server: 'Servidor',
  'No resources available for this server.':
    'No hay recursos disponibles para este servidor.',
  'Resources for {{serverName}}': 'Recursos de {{serverName}}',
  'No resource selected': 'Ningún recurso seleccionado',
  'Resource Detail': 'Detalle del recurso',
  'URI:': 'URI:',
  'MIME Type:': 'Tipo MIME:',
  'Size:': 'Tamaño:',
  '{{count}} bytes': '{{count}} bytes',
  'Reference in chat': 'Referenciar en el chat',
  'MCP server': 'Servidor MCP',
  'MCP resource server': 'Servidor de recursos MCP',
  '{{count}} invalid tools': '{{count}} herramientas no válidas',
  invalid: 'no válida',
  'invalid: {{reason}}': 'no válida: {{reason}}',
  'missing name': 'falta el nombre',
  'missing description': 'falta la descripción',
  '(unnamed)': '(sin nombre)',
  'Warning: This tool cannot be called by the LLM':
    'Aviso: el LLM no puede llamar a esta herramienta',
  Reason: 'Motivo',
  'Tools must have both name and description to be used by the LLM.':
    'Las herramientas deben tener nombre y descripción para que el LLM las use.',
  'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md':
    'Generar un resumen del proyecto y guardarlo en .qwen/PROJECT_SUMMARY.md',
  'No chat client available to generate summary.':
    'No hay cliente de chat disponible para generar el resumen.',
  'Already generating summary, wait for previous request to complete':
    'Ya se está generando el resumen; espera a que termine la petición anterior',
  'No conversation found to summarize.':
    'No se encontró conversación que resumir.',
  'Summary path already exists and is not a generated summary: {{path}}':
    'La ruta del resumen ya existe y no es un resumen generado: {{path}}',
  'Summary path must be within the project root.':
    'La ruta del resumen debe estar dentro de la raíz del proyecto.',
  'Summary path resolves to an existing directory: {{path}}':
    'La ruta del resumen resuelve a un directorio existente: {{path}}',
  'Summary path ends with a separator but is an existing file: {{path}}':
    'La ruta del resumen termina en un separador pero es un archivo existente: {{path}}',
  'Failed to generate project context summary: {{error}}':
    'No se pudo generar el resumen de contexto del proyecto: {{error}}',
  'Saved project summary to {{filePathForDisplay}}.':
    'Resumen del proyecto guardado en {{filePathForDisplay}}.',
  'Saving project summary...': 'Guardando resumen del proyecto...',
  'Generating project summary...': 'Generando resumen del proyecto...',
  'Processing summary...': 'Procesando resumen...',
  'Project summary generated and saved successfully!':
    '¡Resumen del proyecto generado y guardado correctamente!',
  'Saved to: {{filePath}}': 'Guardado en: {{filePath}}',
  'Failed to generate summary - no text content received from LLM response':
    'No se pudo generar el resumen: la respuesta del LLM no contenía texto',
  'Switch the model for this session (--fast for suggestion model, [model-id] to switch immediately).':
    'Cambiar el modelo de esta sesión (--fast para el modelo de sugerencias, [model-id] para cambiar al momento).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, [model-id] to switch immediately).':
    'Cambiar el modelo de esta sesión (--fast para el modelo de sugerencias, --voice para el modelo de transcripción de voz, [model-id] para cambiar al momento).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Cambiar el modelo de esta sesión (--fast para el modelo de sugerencias, --voice para el modelo de transcripción de voz, --vision para el modelo puente de visión, --project para persistir en ajustes de proyecto, --global para persistir en ajustes de usuario, [model-id] para cambiar al momento, o [model-id] [prompt] para ejecutar un prompt puntual en otro modelo; el prompt en línea se envía literal sin expansión de @file).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    'Cambiar el modelo de esta sesión (--fast para el modelo de sugerencias, --voice para el modelo de transcripción de voz, --vision para el modelo puente de visión, --compaction para el modelo de compresión de chat, --image para el modelo de generación de imágenes, --project para persistir en ajustes de proyecto, --global para persistir en ajustes de usuario, [model-id] para cambiar al momento, o [model-id] [prompt] para ejecutar un prompt puntual en otro modelo; el prompt en línea se envía literal sin expansión de @file).',
  "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.":
    "La anulación puntual en línea no está admitida en este modo — ejecuta '/model {{model}}' primero y luego envía tu prompt.",
  "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.":
    "La anulación puntual en línea no puede cambiar de proveedor. '{{model}}' pertenece a otro proveedor — ejecuta '/model {{model}}' primero y luego envía tu prompt.",
  "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.":
    "⚠ '{{model}}' no es un modelo conocido con capacidad de imagen; el puente de visión puede fallar con imágenes.",
  'Set a lighter model for prompt suggestions and speculative execution':
    'Establecer un modelo más ligero para sugerencias de prompt y ejecución especulativa',
  'Toggle voice dictation input': 'Activar o desactivar el dictado por voz',
  'Set the model for voice transcription':
    'Establecer el modelo de transcripción de voz',
  'Set the image-capable model used to transcribe images for a text-only main model':
    'Establecer el modelo con imagen usado para transcribir imágenes cuando el modelo principal es solo texto',
  'Set the model used to generate images':
    'Establecer el modelo usado para generar imágenes',
  'Set the model used for chat compression (auto-compaction)':
    'Establecer el modelo usado para comprimir el chat (autocompactación)',
  'Persist the model selection to the project settings (workspace scope)':
    'Persistir la selección de modelo en los ajustes del proyecto (ámbito del espacio de trabajo)',
  'Persist the model selection to the user settings (global scope)':
    'Persistir la selección de modelo en los ajustes de usuario (ámbito global)',
  'Select Fast Model': 'Seleccionar modelo rápido',
  'Select Vision Model': 'Seleccionar modelo de visión',
  'Select Image Model': 'Seleccionar modelo de imagen',
  'Select Compaction Model': 'Seleccionar modelo de compactación',
  'Select Voice Model': 'Seleccionar modelo de voz',
  'Vision Model': 'Modelo de visión',
  'Image Model': 'Modelo de imagen',
  'Compaction Model': 'Modelo de compactación',
  'Compaction model override cleared':
    'Anulación del modelo de compactación borrada',
  'Current compaction model: {{compactionModel}}\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.':
    'Modelo de compactación actual: {{compactionModel}}\nUsa "/model --compaction <model-id>" para establecerlo, o "/model --compaction clear" para quitar la anulación.',
  'not set (falls back to the main model)':
    'sin definir (usa el modelo principal)',
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --compaction without a model to choose from configured models.':
    'Configura los modelos en settings.modelProviders y asegúrate de que estén definidas las variables de entorno necesarias. En modo interactivo, ejecuta /auth para configurar o cambiar de proveedor, o /model --compaction sin modelo para elegir entre los modelos configurados.',
  'Voice Model': 'Modelo de voz',
  'No voice detected. Please start speaking':
    'No se detectó voz. Empieza a hablar',
  'Selected compaction model is unavailable.':
    'El modelo de compactación seleccionado no está disponible.',
  'Selected voice model is unavailable.':
    'El modelo de voz seleccionado no está disponible.',
  'Selected image model is unavailable.':
    'El modelo de imagen seleccionado no está disponible.',
  "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.":
    "El modelo de voz '{{model}}' está configurado más de una vez. Quita los ID duplicados antes de seleccionarlo para transcripción de voz.",
  'Voice dictation: {{status}} (mode: {{mode}}, {{modelText}}).':
    'Dictado por voz: {{status}} (modo: {{mode}}, {{modelText}}).',
  'model: {{voiceModel}}': 'modelo: {{voiceModel}}',
  'no voice model selected': 'ningún modelo de voz seleccionado',
  'Voice dictation disabled.': 'Dictado por voz desactivado.',
  'Usage: /voice [hold|tap|off|status]': 'Uso: /voice [hold|tap|off|status]',
  'No voice model selected. Run /model --voice to choose one before enabling voice dictation.':
    'No hay modelo de voz seleccionado. Ejecuta /model --voice para elegir uno antes de activar el dictado.',
  'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using {{voiceModel}}.':
    'Dictado por voz activado (modo toque). Toca Espacio en un prompt vacío para empezar, toca de nuevo o pausa para detener y enviar, usando {{voiceModel}}.',
  'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with {{voiceModel}}.':
    'Dictado por voz activado (modo mantener). Mantén Espacio en un prompt vacío para dictar con {{voiceModel}}.',
  'No models are configured.': 'No hay modelos configurados.',
  'Configured models: {{models}}.': 'Modelos configurados: {{models}}.',
  'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.':
    'Configura un ID de modelo único en settings.modelProviders o ejecuta /model --voice para seleccionar un modelo disponible.',
  "Voice model '{{modelName}}' is not configured.":
    "El modelo de voz '{{modelName}}' no está configurado.",
  "Voice model '{{modelName}}' cannot be used for transcription.":
    "El modelo de voz '{{modelName}}' no se puede usar para transcripción.",
  "Voice model '{{modelName}}' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.":
    "El modelo de voz '{{modelName}}' no se puede usar para transcripción. Configura un modelo compatible con OpenAI con baseUrl en settings.modelProviders.",
  'Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.':
    'Configura un modelo compatible con OpenAI con baseUrl en settings.modelProviders.',
  'Microphone access is denied. Enable it for your terminal in System Settings → Privacy & Security → Microphone, then restart voice dictation.':
    'El acceso al micrófono está denegado. Actívalo para tu terminal en Ajustes del Sistema → Privacidad y seguridad → Micrófono, y luego reinicia el dictado por voz.',
  'Voice dictation is not supported on {{platform}}.':
    'El dictado por voz no está admitido en {{platform}}.',
  'Voice dictation needs microphone access, which is unavailable in this WSL session. Use WSLg/PulseAudio, or run Qwen Code on a host with a microphone.':
    'El dictado por voz necesita acceso al micrófono, que no está disponible en esta sesión WSL. Usa WSLg/PulseAudio, o ejecuta Qwen Code en un host con micrófono.',
  'Voice dictation needs microphone access. macOS will ask the first time you record — approve it, then start again. Your first recording may be empty while the dialog is open.':
    'El dictado por voz necesita acceso al micrófono. macOS lo pedirá la primera vez que grabes — apruébalo y vuelve a empezar. La primera grabación puede quedar vacía mientras el diálogo está abierto.',
  'Voice: recording': 'Voz: grabando',
  'Voice: transcribing': 'Voz: transcribiendo',
  'Voice: refining': 'Voz: refinando',
  'listening…': 'escuchando…',
  'transcribing…': 'transcribiendo…',
  'refining…': 'refinando…',
  'Content generator configuration not available.':
    'La configuración del generador de contenido no está disponible.',
  'Authentication type not available.': 'Tipo de autenticación no disponible.',
  'No models available for the current authentication type ({{authType}}).':
    'No hay modelos disponibles para el tipo de autenticación actual ({{authType}}).',
  ' (not in model registry)': ' (no está en el registro de modelos)',
  'Starting a new session, resetting chat, and clearing terminal.':
    'Iniciando una sesión nueva, reiniciando el chat y limpiando el terminal.',
  'Starting a new session and clearing.':
    'Iniciando una sesión nueva y limpiando.',
  'Already compressing, wait for previous request to complete':
    'Ya se está comprimiendo; espera a que termine la petición anterior',
  'Failed to compress chat history.':
    'No se pudo comprimir el historial del chat.',
  'Failed to compress chat history: {{error}}':
    'No se pudo comprimir el historial del chat: {{error}}',
  'Compressing chat history': 'Comprimiendo el historial del chat',
  'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.':
    'Historial del chat comprimido de {{originalTokens}} a {{newTokens}} tokens.',
  'Compression was not beneficial for this history size.':
    'La compresión no resultó beneficiosa para este tamaño de historial.',
  'Chat history compression did not reduce size. This may indicate issues with the compression prompt.':
    'La compresión del historial no redujo el tamaño. Puede indicar problemas con el prompt de compresión.',
  'Could not compress chat history due to a token counting error.':
    'No se pudo comprimir el historial por un error al contar tokens.',
  'Could not compress chat history because the compression summary was empty.':
    'No se pudo comprimir el historial porque el resumen de compresión estaba vacío.',
  'Could not compress chat history because the compression summary was truncated.':
    'No se pudo comprimir el historial porque el resumen de compresión se truncó.',
  'Could not compress chat history due to an API error.':
    'No se pudo comprimir el historial por un error de API.',
  'Could not compress chat history due to an API error: {{detail}}.':
    'No se pudo comprimir el historial por un error de API: {{detail}}.',
  'Could not compress chat history because it is too large for the context window.':
    'No se pudo comprimir el historial porque es demasiado grande para la ventana de contexto.',
  'Configuration is not available.': 'La configuración no está disponible.',
  'Please provide at least one path to add.':
    'Indica al menos una ruta para añadir.',
  'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.':
    'El comando /directory add no está admitido en perfiles de sandbox restrictivos. Usa --include-directories al iniciar la sesión.',
  "Error adding '{{path}}': {{error}}": "Error al añadir '{{path}}': {{error}}",
  'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}':
    'Se añadieron correctamente los archivos QWEN.md de los siguientes directorios si existen:\n- {{directories}}',
  'Error refreshing memory: {{error}}':
    'Error al actualizar la memoria: {{error}}',
  'Successfully added directories:\n- {{directories}}':
    'Directorios añadidos correctamente:\n- {{directories}}',
  'Current workspace directories:\n{{directories}}':
    'Directorios actuales del espacio de trabajo:\n{{directories}}',
  'Please open the following URL in your browser to view the documentation:\n{{url}}':
    'Abre la siguiente URL en el navegador para ver la documentación:\n{{url}}',
  'Opening documentation in your browser: {{url}}':
    'Abriendo la documentación en el navegador: {{url}}',
  'Do you want to proceed?': '¿Quieres continuar?',
  'Yes, allow once': 'Sí, permitir una vez',
  'Allow always': 'Permitir siempre',
  Yes: 'Sí',
  No: 'No',
  'No (esc)': 'No (esc)',
  'Modify in progress:': 'Modificación en curso:',
  'Save and close external editor to continue':
    'Guarda y cierra el editor externo para continuar',
  'Apply this change?': '¿Aplicar este cambio?',
  'Yes, allow always': 'Sí, permitir siempre',
  'Modify with external editor': 'Modificar con el editor externo',
  'No, suggest changes (esc)': 'No, sugerir cambios (esc)',
  "Allow execution of: '{{command}}'?":
    "¿Permitir la ejecución de: '{{command}}'?",
  'Always allow in this project': 'Permitir siempre en este proyecto',
  'Always allow {{action}} in this project':
    'Permitir siempre {{action}} en este proyecto',
  'Always allow for this user': 'Permitir siempre para este usuario',
  'Always allow {{action}} for this user':
    'Permitir siempre {{action}} para este usuario',
  'Yes, restore previous mode ({{mode}})':
    'Sí, restaurar el modo anterior ({{mode}})',
  'Yes, and auto-accept edits': 'Sí, y aceptar ediciones automáticamente',
  'Yes, and manually approve edits': 'Sí, y aprobar ediciones manualmente',
  'No, keep planning (esc)': 'No, seguir planificando (esc)',
  'URLs to fetch:': 'URL a obtener:',
  'MCP Server: {{server}}': 'Servidor MCP: {{server}}',
  'Tool: {{tool}}': 'Herramienta: {{tool}}',
  'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?':
    '¿Permitir la ejecución de la herramienta MCP "{{tool}}" del servidor "{{server}}"?',
  'Shell Command Execution': 'Ejecución de comando de shell',
  'A custom command wants to run the following shell commands:':
    'Un comando personalizado quiere ejecutar los siguientes comandos de shell:',
  'Current Plan:': 'Plan actual:',
  'Progress: {{done}}/{{total}} tasks completed':
    'Progreso: {{done}}/{{total}} tareas completadas',
  ', {{inProgress}} in progress': ', {{inProgress}} en curso',
  'Pending Tasks:': 'Tareas pendientes:',
  'What would you like to do?': '¿Qué te gustaría hacer?',
  'Choose how to proceed with your session:':
    'Elige cómo continuar con tu sesión:',
  'Start new chat session': 'Iniciar una sesión de chat nueva',
  'Continue previous conversation': 'Continuar la conversación anterior',
  'Welcome back! (Last updated: {{timeAgo}})':
    '¡Bienvenido de nuevo! (Última actualización: {{timeAgo}})',
  'Overall Goal:': 'Objetivo general:',
  'Connect a Provider': 'Conectar un proveedor',
  'You must connect a provider to proceed. Press Ctrl+C again to exit.':
    'Debes conectar un proveedor para continuar. Pulsa Ctrl+C de nuevo para salir.',
  'Terms of Services and Privacy Notice':
    'Términos del servicio y aviso de privacidad',
  'Qwen OAuth': 'Qwen OAuth',
  'Discontinued — switch to Coding Plan or API Key':
    'Descatalogado — cambia a Coding Plan o API Key',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select Coding Plan or API Key instead.':
    'El nivel gratuito de Qwen OAuth se descatalogó el 2026-04-15. Selecciona Coding Plan o API Key.',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.':
    'El nivel gratuito de Qwen OAuth se descatalogó el 2026-04-15. Selecciona un modelo de otro proveedor o ejecuta /auth para cambiar.',
  '\n⚠ Qwen OAuth free tier was discontinued on 2026-04-15. Please select another option.\n':
    '\n⚠ El nivel gratuito de Qwen OAuth se descatalogó el 2026-04-15. Selecciona otra opción.\n',
  'Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    'De pago · Hasta 6.000 peticiones/5 h · Todos los modelos de Alibaba Cloud Coding Plan',
  'For teams · Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    'Para equipos · De pago · Hasta 6.000 peticiones/5 h · Todos los modelos de Alibaba Cloud Coding Plan',
  'For individual developers · Pay per model call · 5-hour/weekly quotas':
    'Para desarrolladores individuales · Pago por llamada al modelo · Cuotas de 5 horas/semanales',
  Subscribe: 'Suscribirse',
  'Paid subscription plans from Alibaba Cloud ModelStudio':
    'Planes de suscripción de pago de Alibaba Cloud ModelStudio',
  'Select Subscription Plan': 'Seleccionar plan de suscripción',
  'Alibaba Cloud Coding Plan': 'Alibaba Cloud Coding Plan',
  'Alibaba Cloud Token Plan': 'Alibaba Cloud Token Plan',
  'Pay-as-you-go tokens · Configure ModelStudio standard API key':
    'Tokens de pago por uso · Configurar la API key estándar de ModelStudio',
  'For individuals · Pay-as-you-go tokens · Dedicated Token Plan endpoint':
    'Para particulares · Tokens de pago por uso · Endpoint dedicado de Token Plan',
  'For teams/companies · Credits deducted by token usage · Dedicated API key and base URL':
    'Para equipos/empresas · Créditos según uso de tokens · API key y URL base dedicadas',
  'Token Plan documentation': 'Documentación de Token Plan',
  'Bring your own API key': 'Usa tu propia API key',
  'Browser-based authentication with third-party providers (e.g. OpenRouter, ModelScope)':
    'Autenticación en el navegador con proveedores de terceros (p. ej. OpenRouter, ModelScope)',
  'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.':
    'La autenticación está forzada a {{enforcedType}}, pero ahora usas {{currentType}}.',
  'Qwen Subscription': 'Suscripción de Qwen',
  'Qwen Account with Subscription': 'Cuenta de Qwen con suscripción',
  'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai':
    'Desbloquea Qwen Code + Agent con el plan Plus/Pro en chat.qwen.ai',
  'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.':
    'Abriendo chat.qwen.ai en el navegador… Inicia sesión allí para conectar Qwen Code.',
  "If the browser didn't open, visit:": 'Si el navegador no se abrió, visita:',
  'Waiting for sign-in…': 'Esperando el inicio de sesión…',
  'c to copy link · Esc to cancel':
    'c para copiar el enlace · Esc para cancelar',
  'Authentication timed out. Please try again or select a different authentication method.':
    'La autenticación agotó el tiempo. Inténtalo de nuevo o elige otro método.',
  'Signed in as {{email}}': 'Sesión iniciada como {{email}}',
  'Signed in successfully · {{email}}':
    'Sesión iniciada correctamente · {{email}}',
  'Current plan: Qwen {{plan}}. Qwen Code is ready.':
    'Plan actual: Qwen {{plan}}. Qwen Code está listo.',
  'Model: {{model}}. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.':
    'Modelo: {{model}}. Ejecuta /upgrade para mejorar el plan, /usage para ver el uso, /model para cambiar de modelo o /effort para cambiar el esfuerzo de razonamiento.',
  'Common commands: /usage   /upgrade   /model   /effort   /status   /logout':
    'Comandos habituales: /usage   /upgrade   /model   /effort   /status   /logout',
  'Signed in as {{email}} (Qwen {{plan}})':
    'Sesión iniciada como {{email}} (Qwen {{plan}})',
  'Qwen {{plan}} is active · usage is included with your plan':
    'Qwen {{plan}} está activo · el uso está incluido en tu plan',
  'Model: {{model}}': 'Modelo: {{model}}',
  'Qwen Code is included with Qwen Plus and Pro':
    'Qwen Code está incluido con Qwen Plus y Pro',
  "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.":
    'Has iniciado sesión con una cuenta {{plan}}, que no incluye Qwen Code. Elige Plus o Pro en el navegador; este terminal continúa automáticamente cuando te suscribas.',
  'Waiting for your subscription to become active…':
    'Esperando a que tu suscripción se active…',
  'Your Qwen session has expired. Run /auth to sign in again.':
    'Tu sesión de Qwen ha caducado. Ejecuta /auth para volver a iniciar sesión.',
  'Your login credentials are no longer valid. Run /auth to sign in again.':
    'Tus credenciales ya no son válidas. Ejecuta /auth para volver a iniciar sesión.',
  'Checking your subscription…': 'Comprobando tu suscripción…',
  'Retry Connection': 'Reintentar conexión',
  'View Plans': 'Ver planes',
  'Opens the Qwen Code plans page in your browser':
    'Abre la página de planes de Qwen Code en el navegador',
  'Switch Provider': 'Cambiar de proveedor',
  'Use another account': 'Usar otra cuenta',
  'Choose another model provider': 'Elegir otro proveedor de modelos',
  'Sign out': 'Cerrar sesión',
  'Enter to select, ↑↓ to navigate · Esc to close':
    'Enter para seleccionar, ↑↓ para navegar · Esc para cerrar',
  'Qwen OAuth Authentication': 'Autenticación Qwen OAuth',
  'Please visit this URL to authorize:': 'Visita esta URL para autorizar:',
  'Waiting for authorization': 'Esperando autorización',
  'Time remaining:': 'Tiempo restante:',
  'Qwen OAuth Authentication Timeout':
    'Tiempo de autenticación Qwen OAuth agotado',
  'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.':
    'El token OAuth caducó (más de {{seconds}} segundos). Vuelve a seleccionar el método de autenticación.',
  'Press any key to return to authentication type selection.':
    'Pulsa cualquier tecla para volver a la selección del tipo de autenticación.',
  'Waiting for Qwen OAuth authentication...':
    'Esperando la autenticación Qwen OAuth...',
  'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.':
    'Falta la API key para autenticación compatible con OpenAI. Define settings.security.auth.apiKey o la variable de entorno {{envKeyHint}}.',
  '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.':
    'No se encontró la variable de entorno {{envKeyHint}}. Defínela en tu archivo .env o en las variables de entorno.',
  '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.':
    'No se encontró la variable de entorno {{envKeyHint}} (o define settings.security.auth.apiKey). Defínela en tu archivo .env o en las variables de entorno.',
  'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.':
    'Falta la API key para autenticación compatible con OpenAI. Define la variable de entorno {{envKeyHint}}.',
  'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.':
    'Al proveedor Anthropic le falta el baseUrl obligatorio en modelProviders[].baseUrl.',
  'ANTHROPIC_BASE_URL environment variable not found.':
    'No se encontró la variable de entorno ANTHROPIC_BASE_URL.',
  'Invalid auth method selected.': 'Método de autenticación no válido.',
  'Failed to authenticate. Message: {{message}}':
    'Error de autenticación. Mensaje: {{message}}',
  'Authenticated successfully with {{authType}} credentials.':
    'Autenticación correcta con credenciales {{authType}}.',
  'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}':
    'Valor de QWEN_DEFAULT_AUTH_TYPE no válido: "{{value}}". Valores válidos: {{validValues}}',
  'Select Model': 'Seleccionar modelo',
  ' (this project)': ' (este proyecto)',
  ' (global)': ' (global)',
  'API Key': 'API Key',
  '(default)': '(predeterminado)',
  '(not set)': '(sin definir)',
  Modality: 'Modalidad',
  'Context Window': 'Ventana de contexto',
  text: 'texto',
  'text-only': 'solo texto',
  image: 'imagen',
  pdf: 'pdf',
  audio: 'audio',
  video: 'vídeo',
  'not set': 'sin definir',
  'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.':
    'Modelo de voz actual: {{voiceModel}}\nUsa "/model --voice <model-id>" para establecerlo.',
  'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.':
    'Modelo de visión actual: {{visionModel}}\nUsa "/model --vision <model-id>" para establecer el modelo puente de visión.',
  'Set the vision bridge timeout in seconds (use with --vision)':
    'Establecer el tiempo de espera del puente de visión en segundos (usar con --vision)',
  '--timeout can only be used with --vision.':
    '--timeout solo se puede usar con --vision.',
  'Invalid --timeout value "{{value}}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.':
    'Valor de --timeout no válido "{{value}}". Usa un número entero positivo de segundos, como 60, 60s o 90000ms.',
  'Vision bridge timeout: {{timeout}}':
    'Tiempo de espera del puente de visión: {{timeout}}',
  'Saved vision bridge timeout {{timeout}}{{scope}}. A higher-priority setting keeps the effective timeout at {{effectiveTimeout}}.':
    'Tiempo de espera del puente de visión guardado {{timeout}}{{scope}}. Un ajuste de mayor prioridad mantiene el tiempo efectivo en {{effectiveTimeout}}.',
  'Vision bridge timeout: {{timeout}}\nUse "/model --vision --timeout <seconds>" to change it.':
    'Tiempo de espera del puente de visión: {{timeout}}\nUsa "/model --vision --timeout <seconds>" para cambiarlo.',
  '{{timeout}} (default)': '{{timeout}} (predeterminado)',
  'Current image model: {{imageModel}}\nUse "/model --image <model-id>" to set the image generation model.':
    'Modelo de imagen actual: {{imageModel}}\nUsa "/model --image <model-id>" para establecer el modelo de generación de imágenes.',
  "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.":
    "El modelo de voz '{{modelName}}' es ambiguo. Configura un ID de modelo único antes de usar /model --voice.",
  "Image model '{{modelName}}' matches multiple configured endpoints. Run /model --image without an argument and choose the exact endpoint.":
    "El modelo de imagen '{{modelName}}' coincide con varios endpoints configurados. Ejecuta /model --image sin argumento y elige el endpoint exacto.",
  "Image model '{{modelName}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "El modelo de imagen '{{modelName}}' debe declarar un baseUrl HTTPS válido y una variable de entorno de credenciales.",
  "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "'{{model}}' debe declarar un baseUrl HTTPS válido y una variable de entorno de credenciales.",
  none: 'ninguno',
  unknown: 'desconocido',
  'Manage folder trust settings': 'Gestionar ajustes de confianza de carpetas',
  'Manage permission rules': 'Gestionar reglas de permisos',
  Allow: 'Permitir',
  Ask: 'Preguntar',
  Deny: 'Denegar',
  Workspace: 'Espacio de trabajo',
  "Qwen Code won't ask before using allowed tools.":
    'Qwen Code no preguntará antes de usar herramientas permitidas.',
  'Qwen Code will ask before using these tools.':
    'Qwen Code preguntará antes de usar estas herramientas.',
  'Qwen Code is not allowed to use denied tools.':
    'Qwen Code no puede usar herramientas denegadas.',
  'Manage trusted directories for this workspace.':
    'Gestionar directorios de confianza de este espacio de trabajo.',
  'Any use of the {{tool}} tool': 'Cualquier uso de la herramienta {{tool}}',
  "{{tool}} commands matching '{{pattern}}'":
    "Comandos de {{tool}} que coinciden con '{{pattern}}'",
  'From user settings': 'De ajustes de usuario',
  'From project settings': 'De ajustes de proyecto',
  'From session': 'De la sesión',
  'Project settings': 'Ajustes de proyecto',
  'Checked in at .qwen/settings.json': 'Registrado en .qwen/settings.json',
  'User settings': 'Ajustes de usuario',
  'Saved in at ~/.qwen/settings.json': 'Guardado en ~/.qwen/settings.json',
  'Add a new rule…': 'Añadir una regla nueva…',
  'Add {{type}} permission rule': 'Añadir regla de permiso {{type}}',
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    'Las reglas de permiso son un nombre de herramienta, opcionalmente seguido de un especificador entre paréntesis.',
  'e.g.,': 'p. ej.,',
  or: 'o',
  'Enter permission rule…': 'Introduce la regla de permiso…',
  'Enter to submit · Esc to cancel': 'Enter para enviar · Esc para cancelar',
  'Where should this rule be saved?': '¿Dónde se debe guardar esta regla?',
  'Enter to confirm · Esc to cancel':
    'Enter para confirmar · Esc para cancelar',
  'Delete {{type}} rule?': '¿Eliminar la regla {{type}}?',
  'Are you sure you want to delete this permission rule?':
    '¿Seguro que quieres eliminar esta regla de permiso?',
  'Permissions:': 'Permisos:',
  '(←/→ or tab to cycle)': '(←/→ o tab para ciclar)',
  'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel':
    'Pulsa ↑↓ para navegar · Enter para seleccionar · Escribe para buscar · Esc para cancelar',
  'Search…': 'Buscar…',
  'Add directory…': 'Añadir directorio…',
  'Add directory to workspace': 'Añadir directorio al espacio de trabajo',
  'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.':
    'Qwen Code puede leer archivos del espacio de trabajo y editarlos cuando la aceptación automática de ediciones está activa.',
  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    'Qwen Code podrá leer archivos de este directorio y editarlos cuando la aceptación automática de ediciones esté activa.',
  'Enter the path to the directory:': 'Introduce la ruta del directorio:',
  'Enter directory path…': 'Introduce la ruta del directorio…',
  'Tab to complete · Enter to add · Esc to cancel':
    'Tab para completar · Enter para añadir · Esc para cancelar',
  'Remove directory?': '¿Quitar directorio?',
  'Are you sure you want to remove this directory from the workspace?':
    '¿Seguro que quieres quitar este directorio del espacio de trabajo?',
  '  (Original working directory)': '  (Directorio de trabajo original)',
  '  (from settings)': '  (de ajustes)',
  'Directory does not exist.': 'El directorio no existe.',
  'Path is not a directory.': 'La ruta no es un directorio.',
  'This directory is already in the workspace.':
    'Este directorio ya está en el espacio de trabajo.',
  'Already covered by existing directory: {{dir}}':
    'Ya cubierto por el directorio existente: {{dir}}',
  'Using:': 'En uso:',
  '{{count}} open file': '{{count}} archivo abierto',
  '{{count}} open files': '{{count}} archivos abiertos',
  '(ctrl+g to view)': '(ctrl+g para ver)',
  '{{count}} {{name}} file': '{{count}} archivo {{name}}',
  '{{count}} {{name}} files': '{{count}} archivos {{name}}',
  '{{count}} MCP server': '{{count}} servidor MCP',
  '{{count}} MCP servers': '{{count}} servidores MCP',
  '{{count}} Blocked': '{{count}} bloqueados',
  '(ctrl+t to view)': '(ctrl+t para ver)',
  '(ctrl+t to toggle)': '(ctrl+t para alternar)',
  'Press Ctrl+C again to exit.': 'Pulsa Ctrl+C de nuevo para salir.',
  'Press Ctrl+D again to exit.': 'Pulsa Ctrl+D de nuevo para salir.',
  'Press Esc again to clear.': 'Pulsa Esc de nuevo para borrar.',
  'Ctrl+Q to queue · ↑ to edit queued messages':
    'Ctrl+Q para encolar · ↑ para editar mensajes en cola',
  'Enter to steer · Ctrl+Q to queue':
    'Enter para dirigir · Ctrl+Q para encolar',
  '{{count}} queued': '{{count}} en cola',
  'Queue message for the next turn': 'Encolar mensaje para el siguiente turno',
  'No MCP servers configured.': 'No hay servidores MCP configurados.',
  '◌ MCP servers are starting up ({{count}} initializing)...':
    '◌ Los servidores MCP se están iniciando ({{count}} inicializando)...',
  'Note: First startup may take longer. Tool availability will update automatically.':
    'Nota: el primer inicio puede tardar más. La disponibilidad de herramientas se actualizará sola.',
  'Configured MCP servers:': 'Servidores MCP configurados:',
  Ready: 'Listo',
  'Starting... (first startup may take longer)':
    'Iniciando... (el primer inicio puede tardar más)',
  Disconnected: 'Desconectado',
  '{{count}} tool': '{{count}} herramienta',
  '{{count}} tools': '{{count}} herramientas',
  '{{count}} prompt': '{{count}} indicación',
  '{{count}} prompts': '{{count}} indicaciones',
  '(from {{extensionName}})': '(de {{extensionName}})',
  OAuth: 'OAuth',
  'OAuth expired': 'OAuth caducado',
  'OAuth not authenticated': 'OAuth no autenticado',
  'tools and prompts will appear when ready':
    'las herramientas e indicaciones aparecerán cuando estén listas',
  '{{count}} tools cached': '{{count}} herramientas en caché',
  'Tools:': 'Herramientas:',
  'Parameters:': 'Parámetros:',
  'Prompts:': 'Indicaciones:',
  'Resources:': 'Recursos:',
  Blocked: 'Bloqueado',
  '★ Tips:': '★ Consejos:',
  Use: 'Usa',
  'to show server and tool descriptions':
    'para mostrar descripciones de servidores y herramientas',
  'to show tool parameter schemas':
    'para mostrar esquemas de parámetros de herramientas',
  'to hide descriptions': 'para ocultar descripciones',
  'to authenticate with OAuth-enabled servers':
    'para autenticarte con servidores con OAuth',
  Press: 'Pulsa',
  'to toggle tool descriptions on/off':
    'para mostrar u ocultar descripciones de herramientas',
  "Starting OAuth authentication for MCP server '{{name}}'...":
    "Iniciando autenticación OAuth del servidor MCP '{{name}}'...",
  'Tips:': 'Consejos:',
  'Use /compress when the conversation gets long to summarize history and free up context.':
    'Usa /compress cuando la conversación se alargue para resumir el historial y liberar contexto.',
  'Start a fresh idea with /clear or /new; the previous session stays available in history.':
    'Empieza una idea nueva con /clear o /new; la sesión anterior sigue disponible en el historial.',
  'Use /bug to submit issues to the maintainers when something goes off.':
    'Usa /bug para enviar incidencias a los mantenedores cuando algo falle.',
  'Switch auth type quickly with /auth.':
    'Cambia el tipo de autenticación rápido con /auth.',
  'You can run any shell commands from Qwen Code using ! (e.g. !ls).':
    'Puedes ejecutar cualquier comando de shell desde Qwen Code con ! (p. ej. !ls).',
  'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.':
    'Escribe / para abrir el menú de comandos; Tab autocompleta comandos de barra y prompts guardados.',
  'You can resume a previous conversation by running qwen --continue or qwen --resume.':
    'Puedes reanudar una conversación anterior ejecutando qwen --continue o qwen --resume.',
  'You can switch permission mode quickly with Shift+Tab or /approval-mode.':
    'Puedes cambiar el modo de permisos rápido con Shift+Tab o /approval-mode.',
  'You can switch permission mode quickly with Tab or /approval-mode.':
    'Puedes cambiar el modo de permisos rápido con Tab o /approval-mode.',
  'Try /insight to generate personalized insights from your chat history.':
    'Prueba /insight para generar ideas personalizadas a partir del historial de chat.',
  'Add a QWEN.md file to give Qwen Code persistent project context.':
    'Añade un archivo QWEN.md para dar a Qwen Code contexto persistente del proyecto.',
  'Use /btw to ask a quick side question without disrupting the conversation.':
    'Usa /btw para hacer una pregunta lateral rápida sin interrumpir la conversación.',
  'Context is almost full! Run /compress now or start /new to continue.':
    '¡El contexto está casi lleno! Ejecuta /compress ahora o inicia /new para continuar.',
  'Context is getting full. Use /compress to free up space.':
    'El contexto se está llenando. Usa /compress para liberar espacio.',
  'Long conversation? /compress summarizes history to free context.':
    '¿Conversación larga? /compress resume el historial para liberar contexto.',
  'Agent powering down. Goodbye!': 'El agente se apaga. ¡Adiós!',
  'To continue this session, run': 'Para continuar esta sesión, ejecuta',
  'Interaction Summary': 'Resumen de interacción',
  'Session ID:': 'ID de sesión:',
  'Tool Calls:': 'Llamadas a herramientas:',
  'Success Rate:': 'Tasa de éxito:',
  'User Agreement:': 'Acuerdo del usuario:',
  reviewed: 'revisadas',
  'Code Changes:': 'Cambios de código:',
  Performance: 'Rendimiento',
  'Generation Metrics': 'Métricas de generación',
  'Latest Request': 'Última solicitud',
  'Generation Time': 'Tiempo de generación',
  'Average TTFT': 'TTFT medio',
  'Session TPS': 'TPS de sesión',
  'Wall Time:': 'Tiempo real:',
  'Agent Active:': 'Agente activo:',
  'API Time:': 'Tiempo de API:',
  'Tool Time:': 'Tiempo de herramientas:',
  'Session Stats': 'Estadísticas de sesión',
  'Model Usage': 'Uso del modelo',
  Reqs: 'Pet.',
  'Input Tokens': 'Tokens de entrada',
  'Output Tokens': 'Tokens de salida',
  'Output (incl. Reasoning)': 'Salida (incl. razonamiento)',
  'Savings Highlight:': 'Ahorro destacado:',
  'of input tokens were served from the cache, reducing costs.':
    'de los tokens de entrada se sirvieron desde la caché, reduciendo costes.',
  'Tip: For a full token breakdown, run `/stats model`.':
    'Consejo: para un desglose completo de tokens, ejecuta `/stats model`.',
  'Model Stats For Nerds': 'Estadísticas de modelo para curiosos',
  'Tool Stats For Nerds': 'Estadísticas de herramientas para curiosos',
  Metric: 'Métrica',
  API: 'API',
  Requests: 'Peticiones',
  Errors: 'Errores',
  'Avg Latency': 'Latencia media',
  Tokens: 'Tokens',
  Total: 'Total',
  Prompt: 'Prompt',
  Cached: 'En caché',
  Thoughts: 'Pensamientos',
  Output: 'Salida',
  'No API calls have been made in this session.':
    'No se han hecho llamadas a la API en esta sesión.',
  'Tool Name': 'Nombre de herramienta',
  Calls: 'Llamadas',
  'Success Rate': 'Tasa de éxito',
  'Avg Duration': 'Duración media',
  'User Decision Summary': 'Resumen de decisiones del usuario',
  'Total Reviewed Suggestions:': 'Sugerencias revisadas en total:',
  ' » Accepted:': ' » Aceptadas:',
  ' » Rejected:': ' » Rechazadas:',
  ' » Modified:': ' » Modificadas:',
  ' Overall Agreement Rate:': ' Tasa de acuerdo general:',
  'No tool calls have been made in this session.':
    'No se han hecho llamadas a herramientas en esta sesión.',
  'Session start time is unavailable, cannot calculate stats.':
    'La hora de inicio de sesión no está disponible; no se pueden calcular estadísticas.',
  'Command Format Migration': 'Migración del formato de comandos',
  'Found {{count}} TOML command file:':
    'Se encontró {{count}} archivo de comando TOML:',
  'Found {{count}} TOML command files:':
    'Se encontraron {{count}} archivos de comando TOML:',
  'Current tasks': 'Tareas actuales',
  'Background tasks': 'Tareas en segundo plano',
  'No tasks currently running': 'No hay tareas en ejecución',
  'No entry to show.': 'No hay entrada que mostrar.',
  'needs approval': 'necesita aprobación',
  'Large workflow': 'Flujo de trabajo grande',
  'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).':
    'Flujo de trabajo grande: {{agents}} agentes programados (umbral de aviso {{cap}}).',
  'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).':
    'Flujo de trabajo grande: ~{{tokens}} tokens de salida previstos (umbral de aviso {{cap}}).',
  'rejected — edit config to re-approve':
    'rechazado — edita la configuración para volver a aprobar',
  'Background agent needs approval':
    'El agente en segundo plano necesita aprobación',
  'Approve or deny the request above':
    'Aprueba o deniega la solicitud de arriba',
  'from nested agent': 'de un agente anidado',
  'Requested by {{agent}}': 'Solicitado por {{agent}}',
  '"{{agent}}" needs your approval. Send or clear your input to answer.':
    '"{{agent}}" necesita tu aprobación. Envía o borra tu entrada para responder.',
  Running: 'En ejecución',
  Pausing: 'Pausando',
  Paused: 'En pausa',
  'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.':
    'La pausa es cooperativa; el trabajo en curso puede terminar antes de pausar el flujo. Una llamada de agente que espera aprobación de herramienta mantiene la ejecución en este estado y sigue contando contra el límite de tiempo activo hasta que se responda.',
  'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.':
    'En pausa: no se iniciarán agentes nuevos; el código del script entre llamadas sigue ejecutándose. Pulsa p para reanudar. /clear, /branch y cambiar de sesión cancelan las ejecuciones en pausa.',
  'Pause/resume was rejected; the workflow state changed. Try again.':
    'Se rechazó pausar/reanudar; el estado del flujo cambió. Inténtalo de nuevo.',
  'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.':
    'Consejo: usa `/workflows p <runId>` o Tareas en segundo plano + p para pausar/reanudar de forma cooperativa; usa `/workflows <runId>` para detalles.',
  Completed: 'Completado',
  Failed: 'Fallido',
  Stopped: 'Detenido',
  Shell: 'Shell',
  Monitor: 'Monitor',
  Command: 'Comando',
  Dream: 'Dream',
  '[dream] memory consolidation': '[dream] consolidación de memoria',
  '[dream] memory consolidation (reviewing {{count}} session)':
    '[dream] consolidación de memoria (revisando {{count}} sesión)',
  '[dream] memory consolidation (reviewing {{count}} sessions)':
    '[dream] consolidación de memoria (revisando {{count}} sesiones)',
  '{{count}} session': '{{count}} sesión',
  '{{count}} sessions': '{{count}} sesiones',
  '{{count}} topic': '{{count}} tema',
  '{{count}} topics': '{{count}} temas',
  '{{count}} tokens': '{{count}} tokens',
  '{{count}} tool call': '{{count}} llamada a herramienta',
  '{{count}} tool calls': '{{count}} llamadas a herramientas',
  '{{count}} event': '{{count}} evento',
  '{{count}} events': '{{count}} eventos',
  '{{count}} dropped': '{{count}} descartados',
  'pid {{pid}}': 'pid {{pid}}',
  'exit {{exitCode}}': 'salida {{exitCode}}',
  'Sessions reviewing': 'Sesiones en revisión',
  Progress: 'Progreso',
  'Resume blocked': 'Reanudación bloqueada',
  'Working dir': 'Dir. de trabajo',
  'Output file': 'Archivo de salida',
  'Topics touched ({{count}})': 'Temas tratados ({{count}})',
  '{{count}} more': '{{count}} más',
  'Lock release warning': 'Aviso de liberación de bloqueo',
  'Metadata write warning': 'Aviso de escritura de metadatos',
  "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.":
    'Los sueños posteriores pueden omitirse por bloqueo hasta que el barrido de caducidad de la siguiente sesión limpie el archivo.',
  "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.":
    'La puerta del planificador no vio la marca de tiempo de este sueño; el siguiente ciclo puede dispararse antes de lo habitual.',
  '... and {{count}} more': '... y {{count}} más',
  'The TOML format is deprecated. Would you like to migrate them to Markdown format?':
    'El formato TOML está obsoleto. ¿Quieres migrarlos a formato Markdown?',
  '(Backups will be created and original files will be preserved)':
    '(Se crearán copias de seguridad y se conservarán los archivos originales)',
  'Waiting for user confirmation...': 'Esperando confirmación del usuario...',
  'Enter value...': 'Introduce un valor...',
  'Enter sensitive value...': 'Introduce un valor sensible...',
  'Press Enter to submit, Escape to cancel':
    'Pulsa Enter para enviar, Escape para cancelar',
  'Markdown file already exists: {{filename}}':
    'El archivo Markdown ya existe: {{filename}}',
  'TOML Command Format Deprecation Notice':
    'Aviso de obsolescencia del formato de comandos TOML',
  'Found {{count}} command file(s) in TOML format:':
    'Se encontraron {{count}} archivo(s) de comando en formato TOML:',
  'The TOML format for commands is being deprecated in favor of Markdown format.':
    'El formato TOML de comandos se está dejando de usar a favor de Markdown.',
  'Markdown format is more readable and easier to edit.':
    'El formato Markdown es más legible y fácil de editar.',
  'You can migrate these files automatically using:':
    'Puedes migrar estos archivos automáticamente con:',
  'Or manually convert each file:': 'O convertir cada archivo a mano:',
  'TOML: prompt = "..." / description = "..."':
    'TOML: prompt = "..." / description = "..."',
  'Markdown: YAML frontmatter + content':
    'Markdown: frontmatter YAML + contenido',
  'The migration tool will:': 'La herramienta de migración:',
  'Convert TOML files to Markdown': 'Convertir archivos TOML a Markdown',
  'Create backups of original files':
    'Crear copias de seguridad de los archivos originales',
  'Preserve all command functionality':
    'Conservar toda la funcionalidad de los comandos',
  'TOML format will continue to work for now, but migration is recommended.':
    'El formato TOML seguirá funcionando por ahora, pero se recomienda migrar.',
  'Open extensions page in your browser':
    'Abrir la página de extensiones en el navegador',
  'Unknown extensions source: {{source}}.':
    'Origen de extensiones desconocido: {{source}}.',
  'Would open extensions page in your browser: {{url}} (skipped in test environment)':
    'Se abriría la página de extensiones en el navegador: {{url}} (omitido en el entorno de prueba)',
  'View available extensions at {{url}}':
    'Ver extensiones disponibles en {{url}}',
  'Opening extensions page in your browser: {{url}}':
    'Abriendo la página de extensiones en el navegador: {{url}}',
  'Failed to open browser. Check out the extensions gallery at {{url}}':
    'No se pudo abrir el navegador. Consulta la galería de extensiones en {{url}}',
  'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})':
    'Reintentando en {{seconds}} segundos… (intento {{attempt}}/{{maxRetries}})',
  'Press Ctrl+Y to retry': 'Pulsa Ctrl+Y para reintentar',
  'No failed request to retry.':
    'No hay ninguna petición fallida que reintentar.',
  'to retry last request': 'para reintentar la última petición',
  'to queue for the next turn': 'para encolar en el siguiente turno',
  'API key cannot be empty.': 'La API key no puede estar vacía.',
  'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.':
    'API key no válida. Las API keys de Coding Plan empiezan por "sk-sp-". Compruébalo.',
  'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.':
    'API key no válida. Las claves de pago por uso empiezan por "sk-" o "sk-ws-". Las claves de Token Plan ("sk-sp-") necesitan la entrada Token Plan.',
  'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.':
    'API key no válida. Las API keys de Token Plan empiezan por "sk-sp-". Genera una en la consola de Token Plan, o usa la entrada Standard API Key para una clave de pago por uso.',
  'You can get your Coding Plan API key here':
    'Puedes obtener tu API key de Coding Plan aquí',
  'You can get your Token Plan API key here':
    'Puedes obtener tu API key de Token Plan aquí',
  'API key is stored in settings.env. You can migrate it to a .env file for better security.':
    'La API key está guardada en settings.env. Puedes migrarla a un archivo .env para mayor seguridad.',
  'New model configurations are available for Alibaba Cloud Coding Plan. Update now?':
    'Hay nuevas configuraciones de modelo para Alibaba Cloud Coding Plan. ¿Actualizar ahora?',
  'Coding Plan configuration updated successfully. New models are now available.':
    'Configuración de Coding Plan actualizada correctamente. Ya hay modelos nuevos disponibles.',
  'Coding Plan API key not found. Please re-authenticate with Coding Plan.':
    'No se encontró la API key de Coding Plan. Vuelve a autenticarte con Coding Plan.',
  'Failed to update Coding Plan configuration: {{message}}':
    'No se pudo actualizar la configuración de Coding Plan: {{message}}',
  'You can configure your API key and models in settings.json':
    'Puedes configurar tu API key y modelos en settings.json',
  'Refer to the documentation for setup instructions':
    'Consulta la documentación para las instrucciones de configuración',
  'Coding Plan': 'Coding Plan',
  QwenCloud: 'QwenCloud',
  'QwenCloud · Access Method': 'QwenCloud · Método de acceso',
  'Official recommended setup: Token Plan or Standard API Key':
    'Configuración oficial recomendada: Token Plan o Standard API Key',
  'Pay-as-you-go · Connect with an existing platform API key':
    'Pago por uso · Conectar con una API key existente de la plataforma',
  'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)':
    'Suscripción con cuota mensual de créditos · Endpoint dedicado (ediciones Personal y Team)',
  'China — 千问AI平台': 'China — 千问AI平台',
  'International — QwenCloud': 'Internacional — QwenCloud',
  Platform: 'Plataforma',
  Custom: 'Personalizado',
  'Select Region for Coding Plan': 'Seleccionar región de Coding Plan',
  'Choose based on where your account is registered':
    'Elige según dónde esté registrada tu cuenta',
  'Enter Coding Plan API Key': 'Introduce la API key de Coding Plan',
  'Enter Token Plan API Key': 'Introduce la API key de Token Plan',
  'New model configurations are available for {{region}}. Update now?':
    'Hay nuevas configuraciones de modelo para {{region}}. ¿Actualizar ahora?',
  '{{region}} configuration updated successfully. Model switched to "{{model}}".':
    'Configuración de {{region}} actualizada correctamente. Modelo cambiado a "{{model}}".',
  'Context Usage': 'Uso de contexto',
  '% used': '% usado',
  '% context used': '% de contexto usado',
  'Context exceeds limit! Use /compress or /clear to reduce.':
    '¡El contexto supera el límite! Usa /compress o /clear para reducirlo.',
  'No API response yet. Send a message to see actual usage.':
    'Aún no hay respuesta de la API. Envía un mensaje para ver el uso real.',
  'Estimated usage, including the conversation':
    'Uso estimado, incluida la conversación',
  'No provider usage yet. These are local estimates, including the conversation.':
    'Aún no hay uso del proveedor. Son estimaciones locales, incluida la conversación.',
  'Estimated pre-conversation overhead':
    'Carga estimada previa a la conversación',
  'Context window': 'Ventana de contexto',
  tokens: 'tokens',
  Used: 'Usado',
  Free: 'Libre',
  'Autocompact buffer': 'Buffer autocompact.',
  'Usage by category': 'Uso por categoría',
  'System prompt': 'Prompt del sistema',
  'Built-in tools': 'Herramientas internas',
  'MCP tools': 'Herramientas MCP',
  'Instruction files': 'Arch. instrucciones',
  'Auto memory': 'Memoria automática',
  'Memory files': 'Archivos de memoria',
  Skills: 'Habilidades',
  Messages: 'Mensajes',
  'Startup context': 'Contexto de inicio',
  Unattributed: 'Sin atribuir',
  'Cached prefix': 'Prefijo en caché',
  'Run /context detail for per-item breakdown.':
    'Ejecuta /context detail para el desglose por elemento.',
  'Show context window usage breakdown. Use "/context detail" for per-item breakdown.':
    'Mostrar el desglose de uso de la ventana de contexto. Usa "/context detail" para el desglose por elemento.',
  'Save the context window for the current model.':
    'Guardar la ventana de contexto del modelo actual.',
  'body loaded': 'cuerpo cargado',
  memory: 'memoria',
  '{{region}} configuration updated successfully.':
    'Configuración de {{region}} actualizada correctamente.',
  'Authenticated successfully with {{region}}. API key and model configs saved to settings.json.':
    'Autenticación correcta con {{region}}. API key y configuración de modelos guardadas en settings.json.',
  'Tip: Use /model to switch between available Coding Plan models.':
    'Consejo: usa /model para cambiar entre los modelos disponibles de Coding Plan.',
  'Type something...': 'Escribe algo...',
  Submit: 'Enviar',
  'Submit answers': 'Enviar respuestas',
  Cancel: 'Cancelar',
  'Your answers:': 'Tus respuestas:',
  '(not answered)': '(sin responder)',
  '(Recommended)': '(Recomendado)',
  'Ready to submit your answers?': '¿Listo para enviar tus respuestas?',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select':
    '↑/↓: Navegar | ←/→: Cambiar pestañas | Enter: Seleccionar',
  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navegar | ←/→: Cambiar pestañas | Espacio: Alternar | Enter: Confirmar | Esc: Cancelar',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel':
    '↑/↓: Navegar | ←/→: Cambiar pestañas | Enter: Seleccionar | Esc: Cancelar',
  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: Navegar | Espacio: Alternar | Enter: Confirmar | Esc: Cancelar',
  '↑/↓: Navigate | Enter: Select | Esc: Cancel':
    '↑/↓: Navegar | Enter: Seleccionar | Esc: Cancelar',
  'Authenticate using Qwen OAuth': 'Autenticar con Qwen OAuth',
  'Authenticate using Alibaba Cloud Coding Plan':
    'Autenticar con Alibaba Cloud Coding Plan',
  'Region for Coding Plan (china/global)':
    'Región de Coding Plan (china/global)',
  'API key for Coding Plan': 'API key de Coding Plan',
  'Show current authentication status':
    'Mostrar el estado de autenticación actual',
  'Authentication completed successfully.':
    'Autenticación completada correctamente.',
  'Starting Qwen OAuth authentication...':
    'Iniciando autenticación Qwen OAuth...',
  'Successfully authenticated with Qwen OAuth.':
    'Autenticación correcta con Qwen OAuth.',
  'Failed to authenticate with Qwen OAuth: {{error}}':
    'Error al autenticar con Qwen OAuth: {{error}}',
  'Processing Alibaba Cloud Coding Plan authentication...':
    'Procesando autenticación de Alibaba Cloud Coding Plan...',
  'Successfully authenticated with Alibaba Cloud Coding Plan.':
    'Autenticación correcta con Alibaba Cloud Coding Plan.',
  'Failed to authenticate with Coding Plan: {{error}}':
    'Error al autenticar con Coding Plan: {{error}}',
  '中国 (China)': '中国 (China)',
  '阿里云百炼 (aliyun.com)': '阿里云百炼 (aliyun.com)',
  'Get or set any setting by dot-path key':
    'Obtener o establecer cualquier ajuste por clave de ruta con puntos',
  'Invalid boolean value: "{{value}}". Use "true" or "false".':
    'Valor booleano no válido: "{{value}}". Usa "true" o "false".',
  'Cannot toggle a number setting. Provide a value: key=<number>.':
    'No se puede alternar un ajuste numérico. Indica un valor: key=<number>.',
  'Invalid number value: "{{value}}".':
    'Valor numérico no válido: "{{value}}".',
  'Cannot toggle a string setting. Provide a value: key=<value>.':
    'No se puede alternar un ajuste de texto. Indica un valor: key=<value>.',
  'Cannot toggle an enum setting. Provide one of: {{options}}.':
    'No se puede alternar un ajuste enumerado. Indica uno de: {{options}}.',
  'Invalid enum value: "{{value}}". Valid values: {{options}}.':
    'Valor enumerado no válido: "{{value}}". Valores válidos: {{options}}.',
  'Setting "{{type}}" type cannot be set via /config. Edit settings.json directly.':
    'El tipo de ajuste "{{type}}" no se puede establecer con /config. Edita settings.json directamente.',
  'Unsupported setting type: "{{type}}".':
    'Tipo de ajuste no admitido: "{{type}}".',
  'Available settings:': 'Ajustes disponibles:',
  'Unknown setting key: "{{key}}". Did you mean "{{suggestion}}"?':
    'Clave de ajuste desconocida: "{{key}}". ¿Querías decir "{{suggestion}}"?',
  'Unknown setting key: "{{key}}".': 'Clave de ajuste desconocida: "{{key}}".',
  'Failed to set "{{key}}": {{error}}':
    'No se pudo establecer "{{key}}": {{error}}',
  'Set {{key}} = {{value}}': 'Establecido {{key}} = {{value}}',
  '(This setting requires a restart to take effect.)':
    '(Este ajuste requiere un reinicio para aplicarse.)',
  '(Security-sensitive setting — verify you are not exposing credentials.)':
    '(Ajuste sensible de seguridad — comprueba que no estás exponiendo credenciales.)',
  'Setting tools.approvalMode to "yolo" is blocked via /config for security reasons. Edit settings.json directly if you understand the risks.':
    'Establecer tools.approvalMode en "yolo" está bloqueado vía /config por seguridad. Edita settings.json directamente si entiendes los riesgos.',
  '(empty)': '(vacío)',
  Global: 'Global',
  'Alibaba Cloud (alibabacloud.com)': 'Alibaba Cloud (alibabacloud.com)',
  'Select region for Coding Plan:': 'Selecciona la región de Coding Plan:',
  'Enter your Coding Plan API key: ': 'Introduce tu API key de Coding Plan: ',
  'Select authentication method:': 'Selecciona el método de autenticación:',
  '\n=== Authentication Status ===\n': '\n=== Estado de autenticación ===\n',
  '⚠  No authentication method configured.\n':
    '⚠  No hay método de autenticación configurado.\n',
  'Run one of the following commands to get started:\n':
    'Ejecuta uno de estos comandos para empezar:\n',
  '  qwen auth qwen-oauth     - Authenticate with Qwen OAuth (discontinued)':
    '  qwen auth qwen-oauth     - Autenticar con Qwen OAuth (descatalogado)',
  'Or simply run:': 'O simplemente ejecuta:',
  '  qwen auth                - Interactive authentication setup\n':
    '  qwen auth                - Configuración interactiva de autenticación\n',
  '✓ Authentication Method: Qwen OAuth':
    '✓ Método de autenticación: Qwen OAuth',
  '  Type: Free tier (discontinued 2026-04-15)':
    '  Tipo: nivel gratuito (descatalogado 2026-04-15)',
  '  Limit: No longer available': '  Límite: ya no disponible',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.':
    'El nivel gratuito de Qwen OAuth se descatalogó el 2026-04-15. Ejecuta /auth para cambiar a Coding Plan, OpenRouter, Fireworks AI u otro proveedor.',
  '✓ Authentication Method: Alibaba Cloud Coding Plan':
    '✓ Método de autenticación: Alibaba Cloud Coding Plan',
  '中国 (China) - 阿里云百炼': '中国 (China) - 阿里云百炼',
  'Global - Alibaba Cloud': 'Global - Alibaba Cloud',
  '  Region: {{region}}': '  Región: {{region}}',
  '  Current Model: {{model}}': '  Modelo actual: {{model}}',
  '  Config Version: {{version}}': '  Versión de configuración: {{version}}',
  '  Status: API key configured\n': '  Estado: API key configurada\n',
  '⚠  Authentication Method: Alibaba Cloud Coding Plan (Incomplete)':
    '⚠  Método de autenticación: Alibaba Cloud Coding Plan (incompleto)',
  '  Issue: API key not found in environment or settings\n':
    '  Problema: no se encontró la API key en el entorno ni en los ajustes\n',
  '  Run `qwen auth coding-plan` to re-configure.\n':
    '  Ejecuta `qwen auth coding-plan` para reconfigurar.\n',
  '✓ Authentication Method: {{type}}': '✓ Método de autenticación: {{type}}',
  '  Status: Configured\n': '  Estado: configurado\n',
  'Failed to check authentication status: {{error}}':
    'No se pudo comprobar el estado de autenticación: {{error}}',
  'Select an option:': 'Selecciona una opción:',
  'Raw mode not available. Please run in an interactive terminal.':
    'El modo raw no está disponible. Ejecuta en un terminal interactivo.',
  '(Use ↑ ↓ arrows to navigate, Enter to select, Ctrl+C to exit)\n':
    '(Usa las flechas ↑ ↓ para navegar, Enter para seleccionar, Ctrl+C para salir)\n',
  'Switch to plan mode or exit plan mode': 'Entrar o salir del modo plan',
  'Set how hard reasoning-capable models think ({{tiers}}); mapped and clamped per provider.':
    'Establecer cuánto razonan los modelos con razonamiento ({{tiers}}); se mapea y limita por proveedor.',
  'Choose the output style that shapes how responses are written ({{styles}}, or a custom style name).':
    'Elegir el estilo de salida que define cómo se escriben las respuestas ({{styles}}, o un nombre de estilo personalizado).',
  'It is saved but does not apply while this workspace is untrusted.':
    'Se guarda pero no se aplica mientras este espacio de trabajo no sea de confianza.',
  'Set or control a session goal':
    'Establecer o controlar un objetivo de sesión',
  'Exited plan mode. Previous approval mode restored.':
    'Saliste del modo plan. Se restauró el modo de aprobación anterior.',
  'Enabled plan mode. The agent will analyze and plan without executing tools.':
    'Modo plan activado. El agente analizará y planificará sin ejecutar herramientas.',
  'Already in plan mode. Use "/plan exit" to exit plan mode.':
    'Ya estás en modo plan. Usa "/plan exit" para salir.',
  'Not in plan mode. Use "/plan" to enter plan mode first.':
    'No estás en modo plan. Usa "/plan" para entrar primero.',
  "Set up Qwen Code's status line UI":
    'Configurar la IU de la línea de estado de Qwen Code',
  'Open the memory manager.': 'Abrir el gestor de memoria.',
  'Show current process memory diagnostics':
    'Mostrar diagnósticos de memoria del proceso actual',
  'Record a CPU profile for Chrome DevTools analysis':
    'Grabar un perfil de CPU para analizarlo en Chrome DevTools',
  'Roll back a standalone update to the previous version':
    'Revertir una actualización independiente a la versión anterior',
  'Rollback is not available in ACP mode.':
    'La reversión no está disponible en modo ACP.',
  'Rollback is only available for standalone installations.':
    'La reversión solo está disponible en instalaciones independientes.',
  'Rollback successful. Restart your terminal to use the previous version.':
    'Reversión correcta. Reinicia el terminal para usar la versión anterior.',
  'Rollback failed:': 'Error en la reversión:',
  'Rollback on Windows requires manual intervention. Rename qwen-code.old to qwen-code in your installation directory.':
    'La reversión en Windows requiere intervención manual. Renombra qwen-code.old a qwen-code en el directorio de instalación.',
  'Save a durable memory to the memory system.':
    'Guardar un recuerdo persistente en el sistema de memoria.',
  'Ask a quick side question without affecting the main conversation':
    'Hacer una pregunta lateral rápida sin afectar a la conversación principal',
  'Get a second opinion on the current conversation from a reviewer model':
    'Obtener una segunda opinión de la conversación actual de un modelo revisor',
  'Configure the Advisor model': 'Configurar el modelo Advisor',
  'Disable Advisor': 'Desactivar Advisor',
  'Select Advisor Model': 'Seleccionar modelo Advisor',
  'Advisor disabled': 'Advisor desactivado',
  'Advisor set to {{model}}': 'Advisor establecido en {{model}}',
  'Selected Advisor model is unavailable.':
    'El modelo Advisor seleccionado no está disponible.',
  'Advisor configuration is unavailable.':
    'La configuración de Advisor no está disponible.',
  'Consulting advisor...': 'Consultando al asesor...',
  'Advisor review failed: {{error}}': 'Falló la revisión del asesor: {{error}}',
  'No conversation context available for /advisor':
    'No hay contexto de conversación disponible para /advisor',
  'No conversation context available for /btw':
    'No hay contexto de conversación disponible para /btw',
  'Focus too long (max {{max}} chars)':
    'El foco es demasiado largo (máx. {{max}} caracteres)',
  'Another operation is in progress, wait for it to complete before running /advisor':
    'Hay otra operación en curso; espera a que termine antes de ejecutar /advisor',
  'No response received.': 'No se recibió respuesta.',
  'No model configured.': 'No hay modelo configurado.',
  'Manage Arena sessions': 'Gestionar sesiones de Arena',
  'Start an Arena session with multiple models competing on the same task':
    'Iniciar una sesión de Arena con varios modelos compitiendo en la misma tarea',
  'Stop the current Arena session': 'Detener la sesión de Arena actual',
  'Show the current Arena session status':
    'Mostrar el estado de la sesión de Arena actual',
  'Select a model result and merge its diff into the current workspace':
    'Seleccionar el resultado de un modelo y fusionar su diff en el espacio de trabajo actual',
  'No running Arena session found.':
    'No se encontró ninguna sesión de Arena en ejecución.',
  'No Arena session found. Start one with /arena start.':
    'No se encontró sesión de Arena. Inicia una con /arena start.',
  'Arena session is still running. Wait for it to complete or use /arena stop first.':
    'La sesión de Arena sigue en ejecución. Espera a que termine o usa /arena stop primero.',
  'No successful agent results to select from. All agents failed or were cancelled.':
    'No hay resultados de agentes correctos para seleccionar. Todos fallaron o se cancelaron.',
  'Use /arena stop to end the session.':
    'Usa /arena stop para terminar la sesión.',
  'No idle agent found matching "{{name}}".':
    'No se encontró ningún agente inactivo que coincida con "{{name}}".',
  'Failed to apply changes from {{label}}: {{error}}':
    'No se pudieron aplicar los cambios de {{label}}: {{error}}',
  'Applied changes from {{label}} to workspace. Arena session complete.':
    'Cambios de {{label}} aplicados al espacio de trabajo. Sesión de Arena completada.',
  'Discard all Arena results and clean up worktrees?':
    '¿Descartar todos los resultados de Arena y limpiar los worktrees?',
  'Arena results discarded. All worktrees cleaned up.':
    'Resultados de Arena descartados. Todos los worktrees limpiados.',
  'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.':
    'Arena no está admitido en modo no interactivo. Usa el modo interactivo para iniciar una sesión de Arena.',
  'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.':
    'Arena no está admitido en modo no interactivo. Usa el modo interactivo para detener una sesión de Arena.',
  'Arena is not supported in non-interactive mode.':
    'Arena no está admitido en modo no interactivo.',
  'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.':
    'Ya existe una sesión de Arena. Usa /arena stop o /arena select para terminarla antes de iniciar otra.',
  'Usage: /arena start --models model1,model2 <task>':
    'Uso: /arena start --models model1,model2 <task>',
  'Models to compete (required, at least 2)':
    'Modelos que compiten (obligatorio, al menos 2)',
  'Format: authType:modelId or just modelId':
    'Formato: authType:modelId o solo modelId',
  'Arena requires at least 2 models. Use --models model1,model2 to specify.':
    'Arena requiere al menos 2 modelos. Usa --models model1,model2 para indicarlos.',
  'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}':
    'Arena iniciada con {{count}} agentes en la tarea: "{{task}}"\nModelos:\n{{modelList}}',
  'Arena panes are running in tmux. Attach with: `{{command}}`':
    'Los paneles de Arena se ejecutan en tmux. Conéctate con: `{{command}}`',
  '[{{label}}] failed: {{error}}': '[{{label}}] falló: {{error}}',
  'Loading suggestions...': 'Cargando sugerencias...',
  'Show per-item context usage breakdown.':
    'Mostrar el desglose de uso de contexto por elemento.',
  'No compression needed.': 'No hace falta comprimir.',
  'Context tokens (prompt / auto / hard): {{prompt}} / {{auto}} / {{hard}}':
    'Tokens de contexto (prompt / auto / duro): {{prompt}} / {{auto}} / {{hard}}',
  'Session duration: {{duration}}': 'Duración de la sesión: {{duration}}',
  'Prompts: {{count}}': 'Prompts: {{count}}',
  'API requests: {{count}}': 'Peticiones API: {{count}}',
  'Tokens — prompt: {{prompt}}, output: {{output}}':
    'Tokens — prompt: {{prompt}}, salida: {{output}}',
  'Tool calls: {{total}} ({{success}} ok, {{fail}} fail)':
    'Llamadas a herramientas: {{total}} ({{success}} ok, {{fail}} fallos)',
  'Files: +{{added}} / -{{removed}} lines':
    'Archivos: +{{added}} / -{{removed}} líneas',
  prompt: 'prompt',
  output: 'salida',
  cached: 'en caché',
  'Estimated cost: ${{cost}}': 'Coste estimado: ${{cost}}',
  'No model usage data yet.': 'Aún no hay datos de uso de modelos.',
  'No tool usage data yet.': 'Aún no hay datos de uso de herramientas.',
  Models: 'Modelos',
  'All time': 'Todo el tiempo',
  'Last 7 days': 'Últimos 7 días',
  'Last 30 days': 'Últimos 30 días',
  'N/A': 'N/D',
  Sessions: 'Sesiones',
  days: 'días',
  Input: 'Entrada',
  'Tool calls': 'Llamadas a herramientas',
  'Code changes': 'Cambios de código',
  Projects: 'Proyectos',
  Name: 'Nombre',
  Duration: 'Duración',
  'Activity Heatmap': 'Mapa de calor de actividad',
  'Loading stats...': 'Cargando estadísticas...',
  '↑ tabs · r to cycle dates · esc to close':
    '↑ pestañas · r para ciclar fechas · esc para cerrar',
  Cost: 'Coste',
  Less: 'Menos',
  More: 'Más',
  '(no data)': '(sin datos)',
  d: 'd',
  h: 'h',
  m: 'm',
  'tab · esc': 'tab · esc',
  'tab · r dates · ←→ month · esc': 'tab · r dates · ←→ month · esc',
  'tab · r dates · esc': 'tab · r dates · esc',
  Session: 'Sesión',
  Activity: 'Actividad',
  Efficiency: 'Eficiencia',
  Success: 'Éxito',
  Today: 'Hoy',
  'Cache Hit Rate': 'Tasa de aciertos de caché',
  'Tool Success': 'Éxito de herramientas',
  'Tool Leaderboard': 'Ranking de herramientas',
  Time: 'Tiempo',
  Cache: 'Caché',
  Latency: 'Latencia',
  'Code Impact': 'Impacto en código',
  'Failed to load stats. Press r to retry.':
    'No se pudieron cargar las estadísticas. Pulsa r para reintentar.',
  net: 'neto',
  streak: 'racha',
  best: 'mejor',
  'Token Trend': 'Tendencia de tokens',
  'In/Out': 'Ent/Sal',
  'API Requests': 'Peticiones API',
  'Tool Calls': 'Llamadas a herramientas',
  'Success rate': 'Tasa de éxito',
  'Code Changes': 'Cambios de código',
  Tool: 'Herramienta',
  reqs: 'pet.',
  in: 'ent.',
  out: 'sal.',
  'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.':
    'Las actualizaciones a una versión exacta requieren una instalación independiente. Instala la versión {{version}} a mano con tu método de instalación.',
  'Check for Qwen Code updates and install if available':
    'Buscar actualizaciones de Qwen Code e instalarlas si hay',
  'Qwen Code update available! {{current}} → {{latest}}':
    '¡Hay una actualización de Qwen Code! {{current}} → {{latest}}',
  'A new version of Qwen Code is available! {{current}} → {{latest}}':
    '¡Hay una versión nueva de Qwen Code! {{current}} → {{latest}}',
  'Qwen Code {{version}} is up to date!':
    '¡Qwen Code {{version}} está actualizado!',
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.':
    'No se pudieron comprobar actualizaciones ({{reason}}). Revisa la red o la configuración del registro.',
  'Update check skipped ({{reason}}) — run /update to retry.':
    'Comprobación de actualización omitida ({{reason}}) — ejecuta /update para reintentar.',
  'registry did not respond within {{seconds}}s':
    'el registro no respondió en {{seconds}}s',
  'registry unreachable': 'registro inaccesible',
  'registry error': 'error del registro',
  'Unable to check for updates: {{reason}}':
    'No se pudieron comprobar actualizaciones: {{reason}}',
  'Update successful! The new version will be used on your next run.':
    '¡Actualización correcta! La versión nueva se usará en la próxima ejecución.',
  'An update is already in progress. Restart Qwen Code when it finishes.':
    'Ya hay una actualización en curso. Reinicia Qwen Code cuando termine.',
  'Update downloaded. It will be applied after you exit this session.':
    'Actualización descargada. Se aplicará al salir de esta sesión.',
  'Update failed: {{error}}': 'Error al actualizar: {{error}}',
  'Downloading update...': 'Descargando actualización...',
  'Update successful! Please restart Qwen Code to use the new version. Switching model providers before restarting may not work correctly.':
    '¡Actualización correcta! Reinicia Qwen Code para usar la versión nueva. Cambiar de proveedor de modelos antes de reiniciar puede no funcionar bien.',
  'Automatic update failed. Please try updating manually.':
    'Falló la actualización automática. Intenta actualizar a mano.',
  'Automatic update failed: {{error}}. Re-run the installer to update manually.':
    'Falló la actualización automática: {{error}}. Vuelve a ejecutar el instalador para actualizar a mano.',
  'Running from a local git clone. Please update with "git pull".':
    'Se ejecuta desde un clon git local. Actualiza con "git pull".',
  'Running via npx, update not applicable.':
    'Se ejecuta con npx; la actualización no aplica.',
  'Running via pnpx, update not applicable.':
    'Se ejecuta con pnpx; la actualización no aplica.',
  'Running via bunx, update not applicable.':
    'Se ejecuta con bunx; la actualización no aplica.',
  'Installed via Homebrew. Please update with "brew upgrade".':
    'Instalado con Homebrew. Actualiza con "brew upgrade".',
  "Locally installed. Please update via your project's package.json.":
    'Instalado en local. Actualiza mediante el package.json de tu proyecto.',
  'Update requires sudo. Please run:':
    'La actualización requiere sudo. Ejecuta:',
  'Standalone install detected. Attempting to automatically update now...':
    'Instalación independiente detectada. Intentando actualizar ahora automáticamente...',
  'Standalone install detected. Please rerun the standalone installer to update:':
    'Instalación independiente detectada. Vuelve a ejecutar el instalador independiente para actualizar:',
  'Run the following to update:': 'Ejecuta lo siguiente para actualizar:',
  'Unable to auto-update this standalone installation. Please reinstall from:':
    'No se puede actualizar automáticamente esta instalación independiente. Reinstala desde:',
  'Manual update required. Please reinstall Qwen Code.':
    'Se requiere actualización manual. Reinstala Qwen Code.',
  'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.':
    'Esta sesión usa la imagen de sandbox personalizada {{image}}. Actualiza esa imagen y reinicia Qwen Code.',
  'Update Qwen Code on the host, then restart the sandbox.':
    'Actualiza Qwen Code en el host y luego reinicia el sandbox.',
  'The update will be installed after you exit this session.':
    'La actualización se instalará al salir de esta sesión.',
  'Run /update to install the update on the host.':
    'Ejecuta /update para instalar la actualización en el host.',
  'Run /update to install the update.':
    'Ejecuta /update para instalar la actualización.',
  '⚠️ History gap: earlier conversation was lost before this point (storage interruption) and could not be recovered.':
    '⚠️ Hueco en el historial: la conversación anterior se perdió antes de este punto (interrupción de almacenamiento) y no se pudo recuperar.',
  '{{count}} extension': '{{count}} extensión',
  '{{count}} extensions': '{{count}} extensiones',
  '{{count}} command': '{{count}} comando',
  '{{count}} commands': '{{count}} comandos',
  '{{count}} skill': '{{count}} habilidad',
  '{{count}} skills': '{{count}} habilidades',
  '{{count}} agent': '{{count}} agente',
  '{{count}} agents': '{{count}} agentes',
  '{{count}} workflow': '{{count}} flujo de trabajo',
  '{{count}} workflows': '{{count}} flujos de trabajo',
  '{{count}} hook': '{{count}} hook',
  '{{count}} hooks': '{{count}} hooks',
  '{{count}} extension MCP server': '{{count}} servidor MCP de extensión',
  '{{count}} extension MCP servers': '{{count}} servidores MCP de extensión',
  '{{count}} extension LSP server': '{{count}} servidor LSP de extensión',
  '{{count}} extension LSP servers': '{{count}} servidores LSP de extensión',
  'Reload extension changes from disk':
    'Recargar cambios de extensiones desde disco',
  'Reloaded extensions: {{summary}}': 'Extensiones recargadas: {{summary}}',
  'Reload failed: {{message}}': 'Error al recargar: {{message}}',
  'Reload failed.': 'Error al recargar.',
  'Extensions changed on disk. Run /reload-plugins to apply updates.':
    'Las extensiones cambiaron en disco. Ejecuta /reload-plugins para aplicar las actualizaciones.',
  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.':
    'No se pudo actualizar el contenido de extensiones: {{message}}. Ejecuta /reload-plugins para aplicar las actualizaciones.',
  'Failed to refresh extension content. Run /reload-plugins to apply updates.':
    'No se pudo actualizar el contenido de extensiones. Ejecuta /reload-plugins para aplicar las actualizaciones.',
  'Extension reload did not complete. Run /reload-plugins to try again.':
    'La recarga de extensiones no terminó. Ejecuta /reload-plugins para reintentar.',
  'Precondition check': 'Comprobación de precondición',
  'Precondition not met — this scheduled run was skipped.':
    'No se cumplió la precondición — se omitió esta ejecución programada.',
  'The precondition check was cancelled — this scheduled run was skipped.':
    'Se canceló la comprobación de precondición — se omitió esta ejecución programada.',
  'The precondition check was interrupted — this scheduled run was skipped.':
    'Se interrumpió la comprobación de precondición — se omitió esta ejecución programada.',
  'The precondition check failed — this scheduled run was skipped.':
    'Falló la comprobación de precondición — se omitió esta ejecución programada.',
  'Running this scheduled task in a new session: {{link}}':
    'Ejecutando esta tarea programada en una sesión nueva: {{link}}',
  'This scheduled run could not be started: {{error}}':
    'No se pudo iniciar esta ejecución programada: {{error}}',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording. See the debug log for details.':
    'La grabación de la sesión se detuvo tras un fallo de escritura. Los mensajes nuevos de la sesión afectada no se guardarán. Revisa el espacio en disco y los permisos, y luego inicia una sesión nueva para reanudar la grabación. Consulta el registro de depuración para más detalles.',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.':
    'La grabación de la sesión se detuvo tras un fallo de escritura. Los mensajes nuevos de la sesión afectada no se guardarán. Revisa el espacio en disco y los permisos, y luego ejecuta `/clear` para iniciar una sesión grabada nueva. Consulta el registro de depuración para más detalles.',
  'Maintain project auto-skills based on recent use.':
    'Mantener las habilidades automáticas del proyecto según el uso reciente.',
  'Show project auto-skill lifecycle status.':
    'Mostrar el estado del ciclo de vida de las habilidades automáticas del proyecto.',
  'Run project auto-skill lifecycle maintenance.':
    'Ejecutar el mantenimiento del ciclo de vida de las habilidades automáticas del proyecto.',
  'Restore an archived project auto-skill.':
    'Restaurar una habilidad automática archivada del proyecto.',
  'Auto-skill curator': 'Curador de habilidades automáticas',
  'Last run: {{time}}': 'Última ejecución: {{time}}',
  'Active: {{count}}': 'Activas: {{count}}',
  'Stale: {{count}}': 'Obsoletas: {{count}}',
  'Archived: {{count}}': 'Archivadas: {{count}}',
  'Stale skills:': 'Habilidades obsoletas:',
  'Pinned skills:': 'Habilidades fijadas:',
  'Archived skills:': 'Habilidades archivadas:',
  'Dry run complete.': 'Simulación completada.',
  'Curator run complete.': 'Ejecución del curador completada.',
  'Checked: {{count}}': 'Comprobadas: {{count}}',
  'First observed: {{count}}': 'Observadas por primera vez: {{count}}',
  'Marked stale: {{count}}': 'Marcadas como obsoletas: {{count}}',
  'Reactivated: {{count}}': 'Reactivadas: {{count}}',
  'Skipped archive collisions: {{count}}':
    'Colisiones de archivo omitidas: {{count}}',
  'Archive candidates:': 'Candidatas a archivar:',
  'Skipped archive collisions:': 'Colisiones de archivo omitidas:',
  'Skipped rename errors: {{count}}':
    'Errores de renombrado omitidos: {{count}}',
  'Skipped rename errors:': 'Errores de renombrado omitidos:',
  '{{verb}}: {{count}}': '{{verb}}: {{count}}',
  'Would archive': 'Se archivaría',
  Archived: 'Archivada',
  'Failed to read auto-skill curator status: {{message}}':
    'No se pudo leer el estado del curador de habilidades automáticas: {{message}}',
  'Usage: /curator run [--dry-run]': 'Uso: /curator run [--dry-run]',
  'Failed to run auto-skill curator: {{message}}':
    'No se pudo ejecutar el curador de habilidades automáticas: {{message}}',
  'Usage: /curator restore <directory>': 'Uso: /curator restore <directory>',
  'Restored auto-skill: {{name}}': 'Habilidad automática restaurada: {{name}}',
  'Failed to restore auto-skill: {{message}}':
    'No se pudo restaurar la habilidad automática: {{message}}',
  'Exclude an auto-skill from automatic maintenance.':
    'Excluir una habilidad automática del mantenimiento automático.',
  'Return a pinned auto-skill to automatic maintenance.':
    'Devolver una habilidad automática fijada al mantenimiento automático.',
  'Usage: /curator pin <directory>': 'Uso: /curator pin <directory>',
  'Usage: /curator unpin <directory>': 'Uso: /curator unpin <directory>',
  'Pinned auto-skill: {{name}}': 'Habilidad automática fijada: {{name}}',
  'Unpinned auto-skill: {{name}}': 'Habilidad automática desfijada: {{name}}',
  'Failed to update auto-skill pin: {{message}}':
    'No se pudo actualizar el fijado de la habilidad automática: {{message}}',
  'Auto-skill curator changes are disabled in safe mode.':
    'Los cambios del curador de habilidades automáticas están desactivados en modo seguro.',
  'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.':
    'Los cambios del curador de habilidades automáticas solo están disponibles en espacios de trabajo de confianza. Confía en esta carpeta con `/trust` e inténtalo de nuevo.',
  'Kept model as {{model}}': 'Se mantuvo el modelo {{model}}',
  'Review messages held from other Qwen Code sessions (accept | deny), and manage trusted controllers (controllers | revoke)':
    'Revisar mensajes retenidos de otras sesiones de Qwen Code (accept | deny) y gestionar controladores de confianza (controllers | revoke)',
  'Create a git commit with an AI-drafted message':
    'Crear un commit de git con un mensaje redactado por IA',
  'Could not request an authorization link. Please try signing in again.':
    'No se pudo solicitar un enlace de autorización. Intenta iniciar sesión de nuevo.',
  'Could not complete authorization. Please try signing in again.':
    'No se pudo completar la autorización. Intenta iniciar sesión de nuevo.',
  'Could not read or save Qwen credentials. Check local file permissions and disk space.':
    'No se pudieron leer o guardar las credenciales de Qwen. Revisa los permisos de archivos locales y el espacio en disco.',
  'Could not refresh your Qwen session. Please try again.':
    'No se pudo actualizar tu sesión de Qwen. Inténtalo de nuevo.',
  'You are signed out locally, but the remote session could not be revoked.':
    'Has cerrado sesión en local, pero no se pudo revocar la sesión remota.',
  'Could not remove local Qwen credentials. Check local file permissions.':
    'No se pudieron eliminar las credenciales locales de Qwen. Revisa los permisos de archivos locales.',
  'Authorization or access was denied.':
    'Se denegó la autorización o el acceso.',
  'Too many requests. Please try again later.':
    'Demasiadas peticiones. Inténtalo más tarde.',
  'The network request failed or timed out.':
    'La petición de red falló o agotó el tiempo.',
  'The service returned an invalid response.':
    'El servicio devolvió una respuesta no válida.',
  'Model: {{model}} · Run /usage to see your plan usage':
    'Modelo: {{model}} · Ejecuta /usage para ver el uso de tu plan',
  'Type your request, or /usage': 'Escribe tu petición, o /usage',
  'Try:': 'Prueba:',
  'Open Qwen subscription plans': 'Abrir planes de suscripción de Qwen',
  'Could not open your browser. Visit {{url}}':
    'No se pudo abrir el navegador. Visita {{url}}',
  'Qwen subscription plans: {{url}}': 'Planes de suscripción de Qwen: {{url}}',
  'Sign out of your Qwen account': 'Cerrar sesión de tu cuenta de Qwen',
  'This connection does not require /logout. Use /auth to switch model providers.':
    'Esta conexión no requiere /logout. Usa /auth para cambiar de proveedor de modelos.',
  'This command is only available with Qwen Subscription login. Use /auth to sign in to Qwen Subscription.':
    'Este comando solo está disponible con inicio de sesión de Qwen Subscription. Usa /auth para iniciar sesión en Qwen Subscription.',
  'Wait for the current response to finish before signing out.':
    'Espera a que termine la respuesta actual antes de cerrar sesión.',
  'You are signed out, but the saved authentication selection could not be cleared.':
    'Has cerrado sesión, pero no se pudo borrar la selección de autenticación guardada.',
  'Signed out of Qwen. Use /auth to sign in with another account.':
    'Sesión de Qwen cerrada. Usa /auth para iniciar sesión con otra cuenta.',
  'Tip: Run /usage to see your plan usage.':
    'Consejo: ejecuta /usage para ver el uso de tu plan.',
  'Copied to clipboard': 'Copiado al portapapeles',
  'Copy failed': 'Error al copiar',
  '(API error: {{error}})': '(Error de API: {{error}})',
  'API error': 'Error de API',
  '{{reason}} · retrying in {{seconds}}s · attempt {{attempt}}/{{max}}':
    '{{reason}} · reintentando en {{seconds}}s · intento {{attempt}}/{{max}}',
  '←/→ browse earlier answers': '←/→ ver respuestas anteriores',
  'c copy': 'c copiar',
  'x clear history': 'x borrar historial',
  'Tip: Use /btw to ask a quick side question without interrupting the current work':
    'Consejo: usa /btw para hacer una pregunta lateral rápida sin interrumpir el trabajo actual',
  '(The model tried to call {{tool}} instead of answering directly. Try rephrasing or ask in the main conversation.)':
    '(El modelo intentó llamar a {{tool}} en lugar de responder directamente. Reformula o pregunta en la conversación principal.)',
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]':
    'Uso: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]',
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.':
    'No hay un sistema de hooks activo que recargar. Los cambios en los ajustes de hooks surten efecto al reiniciar esta sesión.',
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.':
    'El interruptor de todos los hooks está guardado, pero su valor se lee al inicializar una sesión; reinicia esta sesión para aplicarlo.',
  'Settings could not be read; the previous hooks are still active.':
    'No se pudieron leer los ajustes; los hooks anteriores siguen activos.',
  'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.':
    'No se pudieron leer los ajustes del sistema ({{paths}}); sus hooks no cambian y se aplicaron las demás ediciones de hooks.',
  'Settings written to {{scope}} could not be reloaded.':
    'No se pudieron recargar los ajustes escritos en {{scope}}.',
  'Workspace settings are not active here; use --scope user.':
    'Los ajustes del espacio de trabajo no están activos aquí; usa --scope user.',
  'No {{event}} hooks are configured in {{scope}} settings.':
    'No hay hooks {{event}} configurados en los ajustes de {{scope}}.',
  'The {{event}} definition no longer exists.':
    'La definición {{event}} ya no existe.',
  'Already disabled in user settings: {{key}}.':
    'Ya desactivado en los ajustes de usuario: {{key}}.',
  'All {{count}} broken hook(s) are already disabled in user settings.':
    'Los {{count}} hook(s) rotos ya están desactivados en los ajustes de usuario.',
  'No matching entry for {{key}} was found in hooks.disabled.':
    'No se encontró ninguna entrada coincidente para {{key}} en hooks.disabled.',
  'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.':
    'Se conservó la entrada de nombre {{name}} en hooks.disabled: otro hook aún la usa.',
  'The same hook is still defined in system settings and keeps running; that file is administrator-owned.':
    'El mismo hook sigue definido en los ajustes del sistema y continúa ejecutándose; ese archivo pertenece al administrador.',
  'Remove: /hooks remove {{target}}': 'Quitar: /hooks remove {{target}}',
  'Per-hook switches persist settings; they do not guarantee an immediate live-session change.':
    'Los interruptores por hook persisten ajustes; no garantizan un cambio inmediato en la sesión en vivo.',
  'A target is required.': 'Se requiere un destino.',
  'System hooks live in an administrator-owned settings file and cannot be removed here.':
    'Los hooks del sistema están en un archivo de ajustes del administrador y no se pueden quitar aquí.',
  'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.':
    'La clave completa coincide con varias definiciones de hook en este ámbito. Quita por un nombre de hook único o edita settings.json.',
  'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.':
    'La clave completa coincide con definiciones de hook distintas entre ámbitos. Indica --scope user o --scope workspace, o quita por un nombre de hook único.',
  'Removed {{key}} from {{scope}} settings.':
    'Se quitó {{key}} de los ajustes de {{scope}}.',
  '"{{target}}" matches more than one hook: {{candidates}}':
    '"{{target}}" coincide con más de un hook: {{candidates}}',
  'No hook matches "{{target}}".': 'Ningún hook coincide con "{{target}}".',
  'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).':
    'Salud de hooks: {{total}} configurados, {{broken}} rotos, {{warning}} aviso(s).',
  'No hook problems found.': 'No se encontraron problemas de hooks.',
  'Disable: /hooks disable {{key}}': 'Desactivar: /hooks disable {{key}}',
  'Disable every broken hook: /hooks disable --broken':
    'Desactivar todos los hooks rotos: /hooks disable --broken',
  'No broken hooks found.': 'No se encontraron hooks rotos.',
  'Disabled {{count}} broken hook(s) in user settings.':
    'Se desactivaron {{count}} hook(s) rotos en los ajustes de usuario.',
  'A target is required, or use --broken or --all.':
    'Se requiere un destino, o usa --broken o --all.',
  'Added {{key}} to hooks.disabled in user settings.':
    'Se añadió {{key}} a hooks.disabled en los ajustes de usuario.',
  'disableAllHooks set to false in user settings.':
    'disableAllHooks establecido en false en los ajustes de usuario.',
  'Another scope overrides disableAllHooks with false.':
    'Otro ámbito anula disableAllHooks con false.',
  'disableAllHooks set to true in user settings.':
    'disableAllHooks establecido en true en los ajustes de usuario.',
  'Another scope still sets disableAllHooks: true.':
    'Otro ámbito sigue estableciendo disableAllHooks: true.',
  'A target is required, or use --all.': 'Se requiere un destino, o usa --all.',
  'Still disabled by hooks.disabled in: {{scopes}}.':
    'Sigue desactivado por hooks.disabled en: {{scopes}}.',
  'Failed to update hooks: {{error}}':
    'No se pudieron actualizar los hooks: {{error}}',
  'Hook definitions reloaded.': 'Definiciones de hooks recargadas.',
  'Hooks were saved, but reloading failed: {{error}}':
    'Los hooks se guardaron, pero falló la recarga: {{error}}',
  'Session hooks cannot be toggled: they are registered for this session only.':
    'Los hooks de sesión no se pueden alternar: están registrados solo para esta sesión.',
  'Hook enabled in {{scopes}} settings.':
    'Hook activado en los ajustes de {{scopes}}.',
  'Hook disabled in {{scopes}} settings.':
    'Hook desactivado en los ajustes de {{scopes}}.',
  'Changed hooks.disabled in {{scopes}} settings.':
    'Se cambió hooks.disabled en los ajustes de {{scopes}}.',
  'All hooks are disabled by disableAllHooks.':
    'Todos los hooks están desactivados por disableAllHooks.',
  'Workspace is untrusted: its hooks are listed but do not run.':
    'El espacio de trabajo no es de confianza: sus hooks se listan pero no se ejecutan.',
  'All hooks are still disabled by disableAllHooks: true.':
    'Todos los hooks siguen desactivados por disableAllHooks: true.',
  'Failed to toggle hook: {{error}}': 'No se pudo alternar el hook: {{error}}',
  'disabled (hooks.disabled)': 'desactivado (hooks.disabled)',
  'disabled (enabled: false)': 'desactivado (enabled: false)',
  'Project hook settings are not available in this session.':
    'Los ajustes de hooks del proyecto no están disponibles en esta sesión.',
  'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Este hook está desactivado por "enabled": false en la definición de su extensión; edita el archivo de hooks de la extensión para volver a activarlo.',
  'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Este hook está desactivado por "enabled": false en su definición; edita settings.json para volver a activarlo.',
  'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Sigue desactivado por "enabled": false en la definición de su extensión; edita el archivo de hooks de la extensión para volver a activarlo.',
  'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Sigue desactivado por "enabled": false en su definición; edita settings.json para volver a activarlo.',
  'Space or d to toggle · Enter to select · Esc to go back':
    'Espacio o d para alternar · Enter para seleccionar · Esc para volver',
  'Press Space or d to toggle this hook.':
    'Pulsa Espacio o d para alternar este hook.',
  'Space or d to toggle · Esc to go back':
    'Espacio o d para alternar · Esc para volver',
  'To add or modify hooks, edit settings.json directly or ask Qwen Code.':
    'Para añadir o modificar hooks, edita settings.json directamente o pide ayuda a Qwen Code.',
  'Memories are advisory context, not enforced rules. Use /permissions for rules that must be enforced.':
    'Los recuerdos son contexto orientativo, no reglas obligatorias. Usa /permissions para reglas que deban aplicarse.',
  'advisory context only; use /permissions for enforced rules':
    'solo contexto orientativo; usa /permissions para reglas obligatorias',
  'PR dependency set: {{delivery}} → {{upstream}}':
    'Dependencia de PR establecida: {{delivery}} → {{upstream}}',
  'PR dependency cleared: {{delivery}}':
    'Dependencia de PR eliminada: {{delivery}}',
  'PR dependencies are supported only for GitHub HTTPS pull request URLs.':
    'Las dependencias de PR solo admiten URL de pull request HTTPS de GitHub.',
  'A PR cannot depend on itself.': 'Una PR no puede depender de sí misma.',
  'Cannot set a dependency on a review or verify PR.':
    'No se puede establecer una dependencia en una PR de revisión o verificación.',
  'Multiple bindings match PR #{{number}}; cannot choose a dependency target.':
    'Varias vinculaciones coinciden con la PR #{{number}}; no se puede elegir una dependencia.',
  'Failed to update PR dependency: {{message}}':
    'No se pudo actualizar la dependencia de PR: {{message}}',
  'PR dependency conflict. Refresh with /pr before retrying.':
    'Conflicto de dependencia de PR. Actualiza la lista con /pr antes de volver a intentarlo.',
  'Failed to update PR dependency.':
    'No se pudo actualizar la dependencia de PR.',
};
