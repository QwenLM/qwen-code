/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Traductions françaises pour Qwen Code CLI

export default {
  'Reads outside the workspace require manual approval in AUTO mode.':
    'En mode automatique, toute lecture hors de l’espace de travail nécessite une approbation manuelle.',
  'Writes outside the workspace require manual approval in AUTO mode.':
    'En mode automatique, toute écriture hors de l’espace de travail nécessite une approbation manuelle.',
  'Commands outside the workspace require manual approval in AUTO mode.':
    'En mode automatique, les commandes exécutées hors de l’espace de travail nécessitent une approbation manuelle.',
  'Rewriting a commit requires manual approval in AUTO mode.':
    'En mode automatique, la réécriture d’un commit nécessite une approbation manuelle.',
  'Auto mode previously blocked this exact action. Review it manually.':
    'Le mode automatique a déjà bloqué cette même action. Vérifiez-la manuellement.',
  'Auto mode reached its consecutive denial limit on this action{{detail}}. Review it manually.':
    'Le mode automatique a atteint la limite de refus consécutifs pour cette action{{detail}}. Vérifiez-la manuellement.',
  'Auto mode reached its session denial limit{{detail}}. Review it manually.':
    'Le mode automatique a atteint la limite de refus pour cette session{{detail}}. Vérifiez l’action manuellement.',
  'Auto mode could not classify consecutive actions. Review this action manually.':
    'Le mode automatique n’a pas pu classer plusieurs actions consécutives. Vérifiez cette action manuellement.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.":
    'Le mode automatique n’a pas pu classer cette action{{detail}}. Vérifiez-la manuellement. Pour continuer sans le classificateur, nous vous recommandons de passer au mode par défaut.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually.":
    'Le mode automatique n’a pas pu classer cette action{{detail}}. Vérifiez-la manuellement.',
  'Media upload failed. No video generation request was sent.':
    'Échec du téléversement du média. Aucune demande de génération vidéo n’a été envoyée.',
  'Video submission timed out.': 'Le délai d’envoi de la vidéo a expiré.',
  'Invalid JSON response. Check the Base URL and video protocol.':
    'Réponse JSON non valide. Vérifiez l’URL de base et le protocole vidéo.',
  'Video service quota or balance exhausted. Check your credits and billing.':
    'Quota ou solde du service vidéo épuisé. Vérifiez vos crédits et votre facturation.',
  'Reopen this session to resume tracking.':
    'Rouvrez la session pour reprendre le suivi.',
  'Reopen this session to resume downloading.':
    'Rouvrez la session pour reprendre le téléchargement.',
  'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.':
    'Réponse d’état vidéo non valide. Vérifiez l’URL de base et le protocole vidéo, puis rouvrez la session.',
  'Video task {{taskId}} completed.': 'Tâche vidéo {{taskId}} terminée.',
  'Video task {{taskId}} partially completed.':
    'Tâche vidéo {{taskId}} partiellement terminée.',
  'Video task {{taskId}} failed.': 'Échec de la tâche vidéo {{taskId}}.',
  'Browse files with /artifacts.': 'Parcourez les fichiers avec /artifacts.',
  'Video file': 'Fichier vidéo',
  'Last frame': 'Dernière image',
  'No failed video download to retry.':
    'Aucun téléchargement vidéo en échec à relancer.',
  'Video download retry started.': 'Téléchargement de la vidéo relancé.',
  'Could not retry the video download.':
    'Impossible de relancer le téléchargement vidéo.',
  'No background tasks.': 'Aucune tâche en arrière-plan.',
  'Background tasks ({{count}} total)':
    'Tâches en arrière-plan ({{count}} au total)',
  'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.':
    'Astuce : dans le champ vide, appuyez sur ↓ pour sélectionner les tâches en bas de l’écran, puis sur Entrée pour afficher les détails et la progression en direct.',
  videos: 'vidéos',
  'text to video': 'texte vers vidéo',
  'frames to video': 'images vers vidéo',
  'reference to video': 'référence vers vidéo',
  'video editing': 'montage vidéo',
  'video extension': 'extension vidéo',
  submitting: 'envoi en cours',
  submission_unknown: 'envoi incertain',
  queued: 'en attente',
  running: 'en cours',
  downloading: 'téléchargement',
  download_failed: 'échec du téléchargement',
  publishing: 'publication',
  partial: 'partiellement terminée',
  completed: 'terminée',
  failed: 'échec',
  unavailable: 'indisponible',
  paused: 'en pause',
  pending: 'en attente',
  saved: 'enregistré',
  registered: 'répertorié',
  '1 task done': '1 tâche terminée',
  '{{count}} tasks done': '{{count}} tâches terminées',
  'Video generation failed or was canceled.':
    'La génération vidéo a échoué ou a été annulée.',
  'Remote video task is no longer available.':
    'La tâche vidéo distante n’est plus disponible.',
  'Video saved. Last frame unavailable.':
    'Vidéo enregistrée. Dernière image indisponible.',
  'Last frame saved. Video unavailable.':
    'Dernière image enregistrée. Vidéo indisponible.',
  'Some generated files could not be downloaded.':
    'Certains fichiers générés n’ont pas pu être téléchargés.',
  'Video task tracking paused. Reopen this session to retry.':
    'Suivi de la tâche vidéo suspendu. Rouvrez la session pour réessayer.',
  'Restore the original video route and credentials to resume.':
    'Rétablissez les paramètres et identifiants vidéo d’origine pour reprendre.',
  'Restore video service authorization to resume.':
    'Rétablissez l’autorisation du service vidéo pour reprendre.',
  'Status temporarily unavailable. Retrying.':
    'État temporairement indisponible. Nouvelle tentative en cours.',
  'File saved. Reopen this session to retry artifact registration.':
    'Fichier enregistré. Rouvrez la session pour réessayer de répertorier l’artefact.',
  'Saved output is missing or has changed.':
    'Le fichier enregistré est manquant ou a changé.',
  'File saved. Retrying artifact registration.':
    'Fichier enregistré. Nouvelle tentative de référencement de l’artefact.',
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.':
    'Envoi non confirmé. Aucun identifiant de tâche reçu. Le suivi en arrière-plan est inactif. Vérifiez auprès du fournisseur avant de renvoyer la demande.',
  Artifacts: 'Artefacts',
  'Browse files produced across workspace sessions':
    'Parcourir les fichiers générés dans les sessions de cet espace de travail',
  'Current session': 'Session actuelle',
  'Previous sessions': 'Sessions précédentes',
  '↑↓ Select · Enter Open · Space Preview · Esc Close':
    '↑↓ Sélectionner · Entrée Ouvrir · Espace Aperçu · Échap Fermer',
  '↑↓ Select · Enter Open · Esc Back':
    '↑↓ Sélectionner · Entrée Ouvrir · Échap Retour',
  'Esc Back': 'Échap Retour',
  'Loading artifacts…': 'Chargement des artefacts…',
  'No matching artifacts': 'Aucun artefact correspondant',
  'No artifacts in this workspace': 'Aucun artefact dans cet espace de travail',
  'Some sessions could not be read.': 'Certaines sessions sont illisibles.',
  'Artifacts are unavailable in this workspace.':
    'Les artefacts sont indisponibles dans cet espace de travail.',
  'File changed or unavailable. Check the original path and file type.':
    'Fichier modifié ou indisponible. Vérifiez le chemin d’origine et le type de fichier.',
  'Opening files requires a local desktop.':
    'Un bureau local est nécessaire pour ouvrir les fichiers.',
  'Could not open this file. Check the path and default application.':
    'Impossible d’ouvrir ce fichier. Vérifiez le chemin et l’application par défaut.',
  'PNG preview unavailable. Press Esc, then Enter to open locally.':
    'Aperçu PNG indisponible. Appuyez sur Échap puis Entrée pour ouvrir le fichier localement.',
  'toolDisplayName.VideoGen': 'Génération de vidéo',
  Usage: 'Utilisation',
  Account: 'Compte',
  'Subscription plan': 'Abonnement',
  'Remaining credits': 'Crédits restants',
  'Credits exhausted': 'Crédits épuisés',
  'Estimated weekly reset': 'Réinitialisation prévue',
  'Weekly reset': 'Réinitialisation hebdo.',
  user: 'utilisateur',
  assistant: 'assistant',
  thinking: 'réflexion',
  task: 'tâche',
  compaction: 'compression',
  info: 'information',
  warning: 'avertissement',
  retry: 'nouvelle tentative',
  'stop-hook': 'hook d’arrêt',
  'away-recap': 'résumé d’absence',
  'user-shell': 'commande utilisateur',
  advisor: 'conseiller',
  'arena-agent': 'agent d’arène',
  'arena-session': 'session d’arène',
  goal: 'objectif',
  'Protected input': 'Saisie protégée',
  'Focused input. Cursor: {{position}}':
    'Saisie active. Curseur : {{position}}',
  'Unfocused input.': 'Saisie inactive.',
  'Focused Prompt: {{value}}': 'Invite active : {{value}}',
  'Prompt: {{value}}': 'Invite : {{value}}',
  'Focused Input: {{value}}': 'Saisie active : {{value}}',
  'Input: {{value}}': 'Saisie : {{value}}',
  'Placeholder: {{value}}': 'Indication : {{value}}',
  'Cursor: {{position}}': 'Curseur : {{position}}',
  'Selected {{value}}': 'Sélectionné {{value}}',
  'Disabled {{value}}': 'Désactivé {{value}}',
  'Focused Toggle on: {{value}}': 'Actif, option activée : {{value}}',
  'Focused Toggle off: {{value}}': 'Actif, option désactivée : {{value}}',
  'Toggle on: {{value}}': 'Option activée : {{value}}',
  'Toggle off: {{value}}': 'Option désactivée : {{value}}',
  'Conversation cleared.': 'Conversation effacée.',
  '{{role}}: {{value}}': '{{role}} : {{value}}',
  'Revision {{value}}': 'Révision {{value}}',
  Dialog: 'Boîte de dialogue',
  'Dialog closed. Focus: prompt.': 'Dialogue fermé. Focus : invite.',
  'Dialog closed.': 'Dialogue fermé.',
  'Waiting for confirmation': 'En attente de confirmation',
  'Working. Escape to cancel.': 'Traitement en cours. Échap pour annuler.',
  'History items {{start}}-{{end}} of {{total}}':
    'Historique {{start}}-{{end}} sur {{total}}.',
  'Worktree: {{value}}': 'Arbre de travail : {{value}}',
  'Workflow mode: on': 'Mode workflow : activé',
  'Workflow mode: on (unavailable)': 'Mode workflow : activé (indisponible)',
  'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.':
    'Maj+Haut/Bas ou Page précédente/suivante pour lire ; Ctrl+Début/Fin pour le premier/dernier élément.',
  'Generated UI': 'Generated UI',
  'Enable bundled Generated UI in supported local sessions. Restart the owning session to apply changes.':
    'Active Generated UI intégré dans les sessions locales compatibles. Redémarrez la session concernée pour appliquer les modifications.',

  // ============================================================================
  // Aide / Composants UI
  // ============================================================================
  '↑ to manage attachments': '↑ pour gérer les pièces jointes',
  '← → select, Delete to remove, ↓ to exit':
    '← → sélectionner, Delete pour retirer, ↓ pour quitter',
  'Attachments: ': 'Pièces jointes : ',
  'Basics:': 'Bases :',
  'Add context': 'Ajouter du contexte',
  'Use {{symbol}} to specify files for context (e.g., {{example}}) to target specific files or folders.':
    'Utilisez {{symbol}} pour spécifier des fichiers de contexte (ex. {{example}}) pour cibler des fichiers ou dossiers spécifiques.',
  '@': '@',
  '@src/myFile.ts': '@src/myFile.ts',
  'Shell mode': 'Mode shell',
  'YOLO mode': 'Mode YOLO',
  'Auto mode': 'Mode auto',
  'auto_mode.entry_notice':
    "Mode auto activé.\n   Un classificateur LLM évalue chaque appel d'outil — les actions sûres sont approuvées automatiquement,\n   les actions risquées sont bloquées. Quitter : Shift+Tab ou /approval-mode default.",
  'plan mode': 'mode plan',
  'auto-accept edits': 'acceptation automatique des modifications',
  'Accepting edits': 'Acceptation des modifications',
  '(shift + tab to cycle)': '(Shift + Tab pour cycler)',
  '(tab to cycle)': '(Tab pour cycler)',
  'Execute shell commands via {{symbol}} (e.g., {{example1}}) or use natural language (e.g., {{example2}}).':
    'Exécutez des commandes shell via {{symbol}} (ex. {{example1}}) ou utilisez le langage naturel (ex. {{example2}}).',
  '!': '!',
  '!npm run start': '!npm run start',
  'start server': 'démarrer le serveur',
  'Commands:': 'Commandes :',
  'shell command': 'commande shell',
  'Model Context Protocol command (from external servers)':
    'Commande Model Context Protocol (depuis des serveurs externes)',
  'Keyboard Shortcuts:': 'Raccourcis clavier :',
  'Toggle this help display': 'Afficher/masquer cette aide',
  'Toggle shell mode': 'Basculer le mode shell',
  'Open command menu': 'Ouvrir le menu des commandes',
  'Add file context': 'Ajouter un contexte de fichier',
  'Accept suggestion / Autocomplete': 'Accepter la suggestion / Autocomplétion',
  'Reverse search history': "Recherche inversée dans l'historique",
  'Press ? again to close': 'Appuyez à nouveau sur ? pour fermer',
  'for shell mode': 'pour le mode shell',
  'for commands': 'pour les commandes',
  'for file paths': 'pour les chemins de fichiers',
  'to clear input': "pour effacer l'entrée",
  'to cycle approvals': 'pour cycler les approbations',
  'to quit': 'pour quitter',
  'for newline': 'pour une nouvelle ligne',
  'to clear screen': "pour effacer l'écran",
  'to search history': "pour rechercher dans l'historique",
  'to paste images': 'pour coller des images',
  'for external editor': 'pour un éditeur externe',
  'Jump through words in the input': "Sauter de mot en mot dans l'entrée",
  'Close dialogs, cancel requests, or quit application':
    "Fermer les boîtes de dialogue, annuler les requêtes ou quitter l'application",
  'New line': 'Nouvelle ligne',
  'New line (Alt+Enter works for certain linux distros)':
    'Nouvelle ligne (Alt+Enter fonctionne sur certaines distributions Linux)',
  'Clear the screen': "Effacer l'écran",
  'Open input in external editor': "Ouvrir l'entrée dans un éditeur externe",
  'Send message': 'Envoyer le message',
  'Initializing...': 'Initialisation...',
  'Connecting to MCP servers... ({{connected}}/{{total}})':
    'Connexion aux MCP servers... ({{connected}}/{{total}})',
  'Type your message or @path/to/file':
    'Tapez votre message ou @chemin/vers/fichier',
  '? for shortcuts': '? pour les raccourcis',
  'Pasting…': 'Collage…',
  "Press 'i' for INSERT mode and 'Esc' for NORMAL mode.":
    "Appuyez sur 'i' pour le mode INSERTION et 'Esc' pour le mode NORMAL.",
  'Cancel operation / Clear input (double press)':
    "Annuler l'opération / Effacer l'entrée (double appui)",
  'Cycle approval modes': "Cycler les modes d'approbation",
  'Cycle through your prompt history': "Parcourir l'historique des invites",
  'For a full list of shortcuts, see {{docPath}}':
    'Pour la liste complète des raccourcis, voir {{docPath}}',
  'docs/keyboard-shortcuts.md': 'docs/keyboard-shortcuts.md',
  'for help on Qwen Code': "pour l'aide de Qwen Code",
  'show version info': 'afficher les informations de version',
  'submit a bug report': 'soumettre un rapport de bogue',
  Status: 'Statut',

  // ============================================================================
  // Informations système
  // ============================================================================
  'Qwen Code': 'Qwen Code',
  Runtime: 'Environnement',
  OS: 'OS',
  Model: 'Modèle',
  'Fast Model': 'Modèle rapide',
  Sandbox: 'Bac à sable',
  'Session ID': 'ID de session',
  'Base URL': 'Base URL',
  Proxy: 'Proxy',
  'Memory Usage': 'Utilisation mémoire',
  'IDE Client': 'Client IDE',

  // ============================================================================
  // Commandes - Général
  // ============================================================================
  'Analyzes the project and creates a tailored QWEN.md file.':
    'Analyse le projet et crée un fichier QWEN.md personnalisé.',
  'List available Qwen Code tools. Usage: /tools [desc]':
    'Lister les outils Qwen Code disponibles. Utilisation : /tools [desc]',
  'Open the skills panel (browse, search, toggle, pick).':
    'Ouvrir le panneau des compétences (parcourir, rechercher, activer, choisir).',
  'Manage Skills': 'Gérer les compétences',
  'Skills configuration saved.': 'Configuration des compétences enregistrée.',
  'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.':
    'Configuration des compétences enregistrée, mais le rafraîchissement a échoué : {{error}}. Redémarrez pour garantir l’application du nouvel état.',
  'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.':
    'L’espace de travail n’est pas approuvé ; les paramètres de l’espace de travail sont ignorés par la configuration fusionnée. Exécutez d’abord /trust, ou modifiez directement ~/.qwen/settings.json pour gérer les compétences au niveau utilisateur.',
  'SkillManager not available.': 'SkillManager non disponible.',
  'Loading skills…': 'Chargement des compétences…',
  'Failed to load skills: {{error}}':
    'Échec du chargement des compétences : {{error}}',
  'Failed to save skills configuration: {{error}}':
    "Échec de l'enregistrement de la configuration des compétences : {{error}}",
  'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.':
    'Toutes les compétences disponibles sont désactivées. Modifiez ~/.qwen/settings.json ou .qwen/settings.json (skills.disabled) pour les réactiver.',
  'Press esc to close.': 'Appuyez sur Échap pour fermer.',
  '{{count}} skills · ': '{{count}} compétences · ',
  '{{matched}} / {{total}} skills · ': '{{matched}} / {{total}} compétences · ',
  'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope':
    'Espace bascule · Entrée choisir (remplit l’entrée) · Échap enregistrer & quitter · portée espace de travail',
  'Search:': 'Recherche :',
  'type to filter…': 'tapez pour filtrer…',
  'No skills are currently available.':
    'Aucune compétence n’est actuellement disponible.',
  'No skills match the search.':
    'Aucune compétence ne correspond à la recherche.',
  'Locked by settings entries you cannot toggle here:':
    'Verrouillées par des entrées de paramètres (impossible de basculer ici) :',
  '{{count}} locked not shown':
    '{{count}} compétences verrouillées non affichées',
  'higher scope': 'portée supérieure',
  '  {{name}} {{description}}  [locked: {{scope}}]':
    '  {{name}} {{description}}  [verrouillée : {{scope}}]',
  '↑/↓ navigate · backspace edits search':
    '↑/↓ naviguer · Retour modifie la recherche',
  Bundled: 'Intégrée',
  'Available Qwen Code CLI tools:': 'Outils Qwen Code CLI disponibles :',
  'No tools available': 'Aucun outil disponible',
  'View or change the approval mode for tool usage':
    "Voir ou modifier le mode d'approbation pour l'utilisation des outils",
  'Invalid approval mode "{{arg}}". Valid modes: {{modes}}':
    'Mode d\'approbation invalide "{{arg}}". Modes valides : {{modes}}',
  'Approval mode set to "{{mode}}"':
    'Mode d\'approbation défini sur "{{mode}}"',
  'View or change the language setting':
    'Voir ou modifier le paramètre de langue',
  'List background tasks (text dump — interactive dialog opens via the footer pill)':
    "Lister les tâches d'arrière-plan (sortie texte ; la boîte de dialogue interactive s'ouvre depuis la pastille du pied de page)",
  'Delete a previous session': 'Supprimer une session précédente',
  'Run installation and environment diagnostics':
    "Exécuter les diagnostics d'installation et d'environnement",
  'Browse dynamic model catalogs and choose which models stay enabled locally':
    'Parcourir les catalogues de modèles dynamiques et choisir ceux qui restent activés localement',
  'Generate a one-line session recap now':
    'Générer maintenant un récapitulatif de session en une ligne',
  'Rename the current conversation. --auto lets the fast model pick a title.':
    'Renommer la conversation en cours. --auto laisse le modèle rapide choisir un titre.',
  'Rewind conversation to a previous turn':
    'Revenir à un tour précédent de la conversation',
  'Rewind Conversation': 'Rembobiner la conversation',
  'No user turns to rewind to.':
    'Aucun tour utilisateur vers lequel rembobiner.',
  'Rewind to: ': 'Rembobiner vers : ',
  'Restore code and conversation': 'Restaurer le code et la conversation',
  'Restore conversation only': 'Restaurer la conversation uniquement',
  'Restore code only': 'Restaurer le code uniquement',
  'Never mind': 'Annuler',
  'Computing file changes...': 'Calcul des modifications de fichiers...',
  'Restoring...': 'Restauration en cours...',
  'Restored {{count}} file(s).': '{{count}} fichier(s) restauré(s).',
  'Failed to restore files: {{error}}':
    'Échec de la restauration des fichiers : {{error}}',
  'Rewind failed: {{error}}': 'Échec du retour en arrière : {{error}}',
  'Cannot rewind conversation: no active model client.':
    'Impossible de revenir en arrière sur la conversation : aucun client de modèle actif.',
  'Code restored, but conversation could not be rewound (no active client).':
    'Code restauré, mais la conversation n’a pas pu être ramenée en arrière (aucun client actif).',
  'Conversation rewound. Edit your prompt and press Enter to continue.':
    'Conversation ramenée en arrière. Modifiez votre invite et appuyez sur Entrée pour continuer.',
  'Rewinding does not affect files edited manually or via shell commands.':
    'Le retour en arrière n’affecte pas les fichiers édités manuellement ou via des commandes shell.',
  'Cannot rewind to a turn that was compressed. Try a more recent turn.':
    'Impossible de revenir à un tour qui a été compressé. Essayez un tour plus récent.',
  'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.':
    "Impossible de ramener la conversation à ce tour : il ne correspond plus à l'historique du modèle (par exemple après une nouvelle tentative). Essayez un tour plus récent.",
  '{{count}} file changed': '{{count}} fichier modifié',
  '{{count}} files changed': '{{count}} fichiers modifiés',
  'Cannot safely restore {{files}}. The files changed or their history is incomplete.':
    'Restauration de {{files}} impossible en toute sécurité. Les fichiers ont changé ou leur historique est incomplet.',
  'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).':
    'La restauration des fichiers est indisponible pour ce tour (aucune modification capturée, ou ce tour est antérieur à la session actuelle).',
  '(+{{insertions}} -{{deletions}} in {{count}} file)':
    '(+{{insertions}} -{{deletions}} dans {{count}} fichier)',
  '(+{{insertions}} -{{deletions}} in {{count}} files)':
    '(+{{insertions}} -{{deletions}} dans {{count}} fichiers)',
  'Failed to restore {{count}} file(s): {{files}}':
    'Échec de la restauration de {{count}} fichier(s) : {{files}}',
  'Cannot restore files: this turn was created before file checkpointing was enabled.':
    "Impossible de restaurer les fichiers : ce tour a été créé avant l'activation des points de contrôle de fichiers.",
  'No files needed to be restored.':
    "Aucun fichier n'a eu besoin d'être restauré.",
  '↑↓ to navigate · Enter to select · Esc to go back':
    '↑↓ naviguer · Enter sélectionner · Esc retour',
  '↑↓ to navigate · Enter to select · Esc to cancel':
    '↑↓ naviguer · Enter sélectionner · Esc annuler',
  'Enter/Y to confirm · Esc/N to go back': 'Enter/Y confirmer · Esc/N retour',
  'change the theme': 'changer le thème',
  'Select Theme': 'Sélectionner un thème',
  Preview: 'Aperçu',
  '(Use Enter to select, Tab to configure scope)':
    '(Utilisez Enter pour sélectionner, Tab pour configurer la portée)',
  '(Use Enter to apply scope, Tab to go back)':
    '(Utilisez Enter pour appliquer la portée, Tab pour revenir)',
  'Theme configuration unavailable due to NO_COLOR env variable.':
    "Configuration du thème indisponible en raison de la variable d'environnement NO_COLOR.",
  'Theme "{{themeName}}" not found.': 'Thème "{{themeName}}" introuvable.',
  'Theme "{{themeName}}" not found in selected scope.':
    'Thème "{{themeName}}" introuvable dans la portée sélectionnée.',
  'Clear conversation history and free up context':
    "Effacer l'historique de conversation et libérer le contexte",
  'Compresses the context by replacing it with a summary.':
    'Compresse le contexte en le remplaçant par un résumé.',
  'open full Qwen Code documentation in your browser':
    'ouvrir la documentation complète de Qwen Code dans votre navigateur',
  'Configuration not available.': 'Configuration non disponible.',
  'Connect an LLM provider': 'Se connecter à un fournisseur LLM',
  'Copy the last AI response to clipboard (/copy N for Nth-latest)':
    'Copier la dernière réponse IA dans le presse-papiers (/copy N pour la Nième)',

  // ============================================================================
  // Commandes - Agents
  // ============================================================================
  'Manage subagents for specialized task delegation.':
    'Gérer les sous-agents pour la délégation de tâches spécialisées.',
  'Manage existing subagents (view, edit, delete).':
    'Gérer les sous-agents existants (voir, modifier, supprimer).',
  'Create a new subagent with guided setup.':
    'Créer un nouveau sous-agent avec configuration guidée.',

  // ============================================================================
  // Agents - Boîte de dialogue de gestion
  // ============================================================================
  Agents: 'Agents',
  'Choose Action': 'Choisir une action',
  'Edit {{name}}': 'Modifier {{name}}',
  'Edit Tools: {{name}}': 'Modifier les outils : {{name}}',
  'Edit Color: {{name}}': 'Modifier la couleur : {{name}}',
  'Delete {{name}}': 'Supprimer {{name}}',
  'Unknown Step': 'Étape inconnue',
  'Esc to close': 'Esc pour fermer',
  Transcript: 'Transcription',
  'Read {{count}} file': 'Lu {{count}} fichier',
  'Read {{count}} files': 'Lu {{count}} fichiers',
  'Reading {{count}} file': 'Lecture de {{count}} fichier',
  'Reading {{count}} files': 'Lecture de {{count}} fichiers',
  'Edited {{count}} file': 'Modifié {{count}} fichier',
  'Edited {{count}} files': 'Modifié {{count}} fichiers',
  'Editing {{count}} file': 'Modification de {{count}} fichier',
  'Editing {{count}} files': 'Modification de {{count}} fichiers',
  'Wrote {{count}} file': 'Écrit {{count}} fichier',
  'Wrote {{count}} files': 'Écrit {{count}} fichiers',
  'Writing {{count}} file': 'Écriture de {{count}} fichier',
  'Writing {{count}} files': 'Écriture de {{count}} fichiers',
  'Searched {{count}} pattern': 'Recherché {{count}} motif',
  'Searched {{count}} patterns': 'Recherché {{count}} motifs',
  'Searching {{count}} pattern': 'Recherche de {{count}} motif',
  'Searching {{count}} patterns': 'Recherche de {{count}} motifs',
  'Listed {{count}} directory': 'Listé {{count}} répertoire',
  'Listed {{count}} directories': 'Listé {{count}} répertoires',
  'Listing {{count}} directory': 'Liste de {{count}} répertoire',
  'Listing {{count}} directories': 'Liste de {{count}} répertoires',
  'Ran {{count}} command': 'Exécuté {{count}} commande',
  'Ran {{count}} commands': 'Exécuté {{count}} commandes',
  'Running {{count}} command': 'Exécution de {{count}} commande',
  'Running {{count}} commands': 'Exécution de {{count}} commandes',
  'Ran {{count}} agent': 'Exécuté {{count}} agent',
  'Ran {{count}} agents': 'Exécuté {{count}} agents',
  'Running {{count}} agent': 'Exécution de {{count}} agent',
  'Running {{count}} agents': 'Exécution de {{count}} agents',
  'Used {{count}} tool': 'Utilisé {{count}} outil',
  'Used {{count}} tools': 'Utilisé {{count}} outils',
  'Using {{count}} tool': 'Utilisation de {{count}} outil',
  'Using {{count}} tools': 'Utilisation de {{count}} outils',
  'Enter to select, ↑↓ to navigate, Esc to close':
    'Enter pour sélectionner, ↑↓ pour naviguer, Esc pour fermer',
  'Esc to go back': 'Esc pour revenir',
  'Enter to confirm, Esc to cancel': 'Enter pour confirmer, Esc pour annuler',
  'Enter to select, ↑↓ to navigate, Esc to go back':
    'Enter pour sélectionner, ↑↓ pour naviguer, Esc pour revenir',
  'Enter to submit, Esc to go back': 'Enter pour soumettre, Esc pour revenir',
  'Invalid step: {{step}}': 'Étape invalide : {{step}}',
  'No subagents found.': 'Aucun sous-agent trouvé.',
  "Use '/agents create' to create your first subagent.":
    "Utilisez '/agents create' pour créer votre premier sous-agent.",
  '(built-in)': '(intégré)',
  '(overridden by project level agent)':
    '(remplacé par un agent au niveau du projet)',
  'Project Level ({{path}})': 'Niveau projet ({{path}})',
  'User Level ({{path}})': 'Niveau utilisateur ({{path}})',
  'Built-in Agents': 'Agents intégrés',
  'Extension Agents': "Agents d'extension",
  'Using: {{count}} agents': 'Utilisation : {{count}} agents',
  'View Agent': "Voir l'agent",
  'Edit Agent': "Modifier l'agent",
  'Delete Agent': "Supprimer l'agent",
  Back: 'Retour',
  'No agent selected': 'Aucun agent sélectionné',
  'File Path: ': 'Chemin du fichier : ',
  'Tools: ': 'Outils : ',
  'Color: ': 'Couleur : ',
  'Description:': 'Description :',
  'System Prompt:': 'Invite système :',
  'Open in editor': "Ouvrir dans l'éditeur",
  'Edit tools': 'Modifier les outils',
  'Edit color': 'Modifier la couleur',
  '✗ Error:': '✗ Erreur :',
  'Are you sure you want to delete agent "{{name}}"?':
    'Êtes-vous sûr de vouloir supprimer l\'agent "{{name}}" ?',

  // ============================================================================
  // Agents - Assistant de création
  // ============================================================================
  'Project Level (.qwen/agents/)': 'Niveau projet (.qwen/agents/)',
  'User Level (~/.qwen/agents/)': 'Niveau utilisateur (~/.qwen/agents/)',
  '✓ Subagent Created Successfully!': '✓ Sous-agent créé avec succès !',
  'Subagent "{{name}}" has been saved to {{level}} level.':
    'Le sous-agent "{{name}}" a été enregistré au niveau {{level}}.',
  'Name: ': 'Nom : ',
  'Location: ': 'Emplacement : ',
  '✗ Error saving subagent:': '✗ Erreur lors de la sauvegarde du sous-agent :',
  'Warnings:': 'Avertissements :',
  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent':
    'Le nom "{{name}}" existe déjà au niveau {{level}} - le sous-agent existant sera écrasé',
  'Name "{{name}}" exists at user level - project level will take precedence':
    'Le nom "{{name}}" existe au niveau utilisateur - le niveau projet aura la priorité',
  'Name "{{name}}" exists at project level - existing subagent will take precedence':
    'Le nom "{{name}}" existe au niveau projet - le sous-agent existant aura la priorité',
  'Description is over {{length}} characters':
    'La description dépasse {{length}} caractères',
  'System prompt is over {{length}} characters':
    "L'invite système dépasse {{length}} caractères",
  'Step {{n}}: Choose Location': "Étape {{n}} : Choisir l'emplacement",
  'Step {{n}}: Choose Generation Method':
    'Étape {{n}} : Choisir la méthode de génération',
  'Generate with Qwen Code (Recommended)':
    'Générer avec Qwen Code (Recommandé)',
  'Manual Creation': 'Création manuelle',
  'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)':
    'Décrivez ce que ce sous-agent doit faire et quand il doit être utilisé. (Soyez complet pour de meilleurs résultats)',
  'e.g., Expert code reviewer that reviews code based on best practices...':
    'ex. Réviseur de code expert qui révise le code selon les meilleures pratiques...',
  'Generating subagent configuration...':
    'Génération de la configuration du sous-agent...',
  'Failed to generate subagent: {{error}}':
    'Échec de la génération du sous-agent : {{error}}',
  'Step {{n}}: Describe Your Subagent':
    'Étape {{n}} : Décrire votre sous-agent',
  'Step {{n}}: Enter Subagent Name':
    'Étape {{n}} : Entrer le nom du sous-agent',
  'Step {{n}}: Enter System Prompt': "Étape {{n}} : Entrer l'invite système",
  'Step {{n}}: Enter Description': 'Étape {{n}} : Entrer la description',
  'Step {{n}}: Select Tools': 'Étape {{n}} : Sélectionner les outils',
  'All Tools (Default)': 'Tous les outils (par défaut)',
  'All Tools': 'Tous les outils',
  'Read-only Tools': 'Outils en lecture seule',
  'Read & Edit Tools': 'Outils lecture et édition',
  'Read & Edit & Execution Tools': 'Outils lecture, édition et exécution',
  'All tools selected, including MCP tools':
    'Tous les outils sélectionnés, y compris les MCP tools',
  'Selected tools:': 'Outils sélectionnés :',
  'Read-only tools:': 'Outils en lecture seule :',
  'Edit tools:': "Outils d'édition :",
  'Execution tools:': "Outils d'exécution :",
  'Step {{n}}: Choose Background Color':
    "Étape {{n}} : Choisir la couleur d'arrière-plan",
  'Step {{n}}: Confirm and Save': 'Étape {{n}} : Confirmer et enregistrer',
  'Esc to cancel': 'Esc pour annuler',
  'Press Enter to save, e to save and edit, Esc to go back':
    'Appuyez sur Enter pour enregistrer, e pour enregistrer et modifier, Esc pour revenir',
  'Press Enter to continue, {{navigation}}Esc to {{action}}':
    'Appuyez sur Enter pour continuer, {{navigation}}Esc pour {{action}}',
  cancel: 'annuler',
  'go back': 'revenir',
  '↑↓ to navigate, ': '↑↓ pour naviguer, ',
  'Enter a clear, unique name for this subagent.':
    'Entrez un nom clair et unique pour ce sous-agent.',
  'e.g., Code Reviewer': 'ex. Réviseur de code',
  'Name cannot be empty.': 'Le nom ne peut pas être vide.',
  "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.":
    "Rédigez l'invite système qui définit le comportement de ce sous-agent. Soyez complet pour de meilleurs résultats.",
  'e.g., You are an expert code reviewer...':
    'ex. Vous êtes un réviseur de code expert...',
  'System prompt cannot be empty.': "L'invite système ne peut pas être vide.",
  'Describe when and how this subagent should be used.':
    'Décrivez quand et comment ce sous-agent doit être utilisé.',
  'e.g., Reviews code for best practices and potential bugs.':
    'ex. Révise le code pour les meilleures pratiques et les bogues potentiels.',
  'Description cannot be empty.': 'La description ne peut pas être vide.',
  'Failed to launch editor: {{error}}':
    "Échec du lancement de l'éditeur : {{error}}",
  'Failed to save and edit subagent: {{error}}':
    'Échec de la sauvegarde et modification du sous-agent : {{error}}',

  // ============================================================================
  // Extensions - Boîte de dialogue de gestion
  // ============================================================================
  'Manage Extensions': 'Gérer les extensions',
  'Extension Details': "Détails de l'extension",
  'View Extension': "Voir l'extension",
  'Update Extension': "Mettre à jour l'extension",
  'Disable Extension': "Désactiver l'extension",
  'Enable Extension': "Activer l'extension",
  'Uninstall Extension': "Désinstaller l'extension",
  'Select Scope': 'Sélectionner la portée',
  'User Scope': 'Portée utilisateur',
  'Workspace Scope': 'Portée espace de travail',
  'No extensions found.': 'Aucune extension trouvée.',
  'Updating...': 'Mise à jour...',
  Unknown: 'Inconnu',
  Error: 'Erreur',
  'Stopped because': 'Arrêté parce que',
  'Version:': 'Version :',
  'Status:': 'Statut :',
  'Mod:': 'Mod :',
  'not running: {{reason}}': "ne s'exécute pas : {{reason}}",
  'Skipped:': 'Ignorés :',
  'hooks for {{events}}': 'hooks de {{events}}',
  'Failures:': 'Échecs :',
  '{{count}} in this session, last: {{failure}}':
    '{{count}} dans cette session, dernier : {{failure}}',
  'another Mod was disabled or removed; restart to run the rest':
    'un autre Mod a été désactivé ou supprimé ; redémarrez pour exécuter les autres',
  'Are you sure you want to uninstall extension "{{name}}"?':
    'Êtes-vous sûr de vouloir désinstaller l\'extension "{{name}}" ?',
  'This action cannot be undone.': 'Cette action est irréversible.',
  'Extension "{{name}}" updated successfully.':
    'Extension "{{name}}" mise à jour avec succès.',
  'Name:': 'Nom :',
  'MCP Servers:': 'MCP Servers :',
  'Settings:': 'Paramètres :',
  active: 'actif',
  disabled: 'désactivé',
  enabled: 'activé',
  'disabled (bare mode)': 'désactivé (mode minimal)',
  'disabled (safe mode)': 'désactivé (mode sécurisé)',
  'disabled (disableAllHooks)': 'désactivé (disableAllHooks)',
  'disabled (not approved)': 'désactivé (non approuvé)',
  'disabled (rejected)': 'désactivé (refusé)',
  'disabled (folder not trusted)': 'désactivé (dossier non approuvé)',
  'disabled (turned off for this session)':
    'désactivé (désactivé pour cette session)',
  'View Details': 'Voir les détails',
  'Update failed:': 'Échec de la mise à jour :',
  'Updating {{name}}...': 'Mise à jour de {{name}}...',
  'Update complete!': 'Mise à jour terminée !',
  'User (global)': 'Utilisateur (global)',
  'Workspace (project-specific)': 'Espace de travail (spécifique au projet)',
  'Disable "{{name}}" - Select Scope':
    'Désactiver "{{name}}" - Sélectionner la portée',
  'Enable "{{name}}" - Select Scope':
    'Activer "{{name}}" - Sélectionner la portée',
  'No extension selected': 'Aucune extension sélectionnée',
  '{{count}} extensions installed': '{{count}} extensions installées',
  "Use '/extensions install' to install your first extension.":
    "Utilisez '/extensions install' pour installer votre première extension.",
  'up to date': 'à jour',
  'update available': 'mise à jour disponible',
  'checking...': 'vérification...',
  'not updatable': 'non mise à jour possible',
  error: 'erreur',

  // ============================================================================
  // Commandes - Général (suite)
  // ============================================================================
  'View and edit Qwen Code settings':
    'Voir et modifier les paramètres de Qwen Code',
  Settings: 'Paramètres',
  'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.':
    'Pour voir les changements, Qwen Code doit être redémarré. Appuyez sur r pour quitter et appliquer les changements maintenant.',
  // ============================================================================
  // Étiquettes des paramètres
  // ============================================================================
  'Vim Mode': 'Mode Vim',
  'Attribution: commit': 'Attribution : commit',
  'Terminal Bell Notification': 'Notification sonore du terminal',
  'Enable Usage Statistics': "Activer les statistiques d'utilisation",
  Theme: 'Thème',
  'Preferred Editor': 'Éditeur préféré',
  'Auto-connect to IDE': "Connexion automatique à l'IDE",
  'Debug Keystroke Logging': 'Journalisation des frappes de débogage',
  'Language: UI': 'Langue : Interface',
  'Language: Model': 'Langue : Modèle',
  'Language: Display Translation': "Langue : Traduction de l'affichage",
  'Output Format': 'Format de sortie',
  'Hide Window Title': 'Masquer le titre de la fenêtre',
  'Show Status in Title': 'Afficher le statut dans le titre',
  'Hide Tips': 'Masquer les conseils',
  'Show Tool Call Arguments': 'Afficher les arguments des appels d’outils',
  'Show Line Numbers in Code': 'Afficher les numéros de ligne dans le code',
  'Show Citations': 'Afficher les citations',
  'Custom Witty Phrases': 'Phrases personnalisées spirituelles',
  'Show Welcome Back Dialog': 'Afficher le dialogue de bienvenue',
  'Enable User Feedback': 'Activer les retours utilisateur',
  'How is Qwen doing this session? (optional)':
    'Comment se passe cette session avec Qwen ? (facultatif)',
  Bad: 'Mauvais',
  Fine: 'Correct',
  Good: 'Bien',
  Dismiss: 'Ignorer',
  'Screen Reader Mode': "Mode lecteur d'écran",
  'Max Session Turns': 'Nombre maximum de tours de session',
  'Skip Next Speaker Check':
    'Ignorer la vérification du prochain interlocuteur',
  'Skip Startup Context': 'Ignorer le contexte de démarrage',
  'Enable OpenAI Logging': 'Activer la journalisation OpenAI',
  'OpenAI Logging Directory': 'Répertoire de journalisation OpenAI',
  Timeout: "Délai d'attente",
  'Max Retries': 'Nombre maximum de tentatives',
  'Load Memory From Include Directories':
    'Charger la mémoire depuis les répertoires inclus',
  'Respect .gitignore': 'Respecter .gitignore',
  'Respect .qwenignore': 'Respecter .qwenignore',
  'Enable Recursive File Search': 'Activer la recherche récursive de fichiers',
  'Interactive Shell (PTY)': 'Shell interactif (PTY)',
  'Show Color': 'Afficher les couleurs',
  'Auto Accept': 'Acceptation automatique',
  'Use Ripgrep': 'Utiliser Ripgrep',
  'Use Builtin Ripgrep': 'Utiliser Ripgrep intégré',
  'Tool Output Truncation Threshold':
    'Seuil de troncature de sortie des outils',
  'Tool Output Truncation Lines': 'Lignes de troncature de sortie des outils',
  'Folder Trust': 'Confiance des dossiers',
  'Tool Schema Compliance': 'Conformité Tool Schema',
  Unset: 'Non défini',
  'Auto (detect from system)': 'Auto (détecter depuis le système)',
  'Auto (follow user input)': "Auto (suivre l'entrée utilisateur)",
  'Auto (detect terminal theme)': 'Auto (détecter le thème du terminal)',
  Text: 'Texte',
  JSON: 'JSON',
  Plan: 'Plan',
  'Ask permissions': "Demander l'autorisation",
  'Auto Edit': 'Édition automatique',
  YOLO: 'YOLO',
  'toggle vim mode on/off': 'activer/désactiver le mode Vim',
  'Show model-specific usage statistics.':
    "Afficher les statistiques d'utilisation spécifiques au modèle.",
  'Show tool-specific usage statistics.':
    "Afficher les statistiques d'utilisation spécifiques aux outils.",
  'Show daily token usage statistics.':
    "Afficher les statistiques quotidiennes d'utilisation des tokens.",
  'Show monthly token usage statistics.':
    "Afficher les statistiques mensuelles d'utilisation des tokens.",
  'Export token usage statistics to CSV or JSON.':
    "Exporter les statistiques d'utilisation des tokens en CSV ou JSON.",
  'No usage data.': "Aucune donnée d'utilisation.",
  '{{label}}: {{tokens}} tokens ({{requests}} requests)':
    '{{label}} : {{tokens}} tokens ({{requests}} requêtes)',
  'Daily token usage for {{value}}':
    'Utilisation quotidienne des tokens pour {{value}}',
  'Monthly token usage for {{value}}':
    'Utilisation mensuelle des tokens pour {{value}}',
  'Total: {{tokens}} tokens': 'Total : {{tokens}} tokens',
  'Requests: {{requests}}': 'Requêtes : {{requests}}',
  'Breakdown:': 'Détail :',
  'Input: {{tokens}}': 'Entrée : {{tokens}}',
  'Output: {{tokens}}': 'Sortie : {{tokens}}',
  'Cached (included in Input): {{tokens}}':
    'Cache (inclus dans l’entrée) : {{tokens}}',
  'Thoughts: {{tokens}}': 'Raisonnement : {{tokens}}',
  'By model:': 'Par modèle :',
  'By auth type:': "Par type d'authentification :",
  'By model/auth type:': "Par modèle/type d'authentification :",
  'By source:': 'Par source :',
  'Failed to load token usage stats: {{error}}':
    "Échec du chargement des statistiques d'utilisation des tokens : {{error}}",
  'Expected --format csv or --format json.':
    '--format csv ou --format json attendu.',
  'Expected a file path after --output.':
    'Un chemin de fichier est attendu après --output.',
  'Unexpected argument: {{argument}}': 'Argument inattendu : {{argument}}',
  'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]':
    'Utilisation : /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
  'Token usage export path must be within the project working directory.':
    "Le chemin d'export de l'utilisation des tokens doit rester dans le répertoire de travail du projet.",
  'Export target does not exist: {{path}}':
    "La cible d'export n'existe pas : {{path}}",
  'Cannot resolve export path within the working directory.':
    "Impossible de résoudre le chemin d'export dans le répertoire de travail.",
  'Could not create a temporary export file.':
    "Impossible de créer un fichier d'export temporaire.",
  'Token usage exported to {{format}}: {{path}}':
    'Utilisation des tokens exportée en {{format}} : {{path}}',
  'Failed to export token usage stats: {{error}}':
    "Échec de l'export des statistiques d'utilisation des tokens : {{error}}",
  'Unclosed quote in arguments.': 'Guillemet non fermé dans les arguments.',
  'Note: generation timing (TTFT/TPS) belongs to generation metrics.':
    'Remarque : les temps de génération (TTFT/TPS) relèvent des métriques de génération.',
  'exit the cli': 'quitter le CLI',
  'Manage workspace directories':
    "Gérer les répertoires de l'espace de travail",
  'Add directories to the workspace. Use comma to separate multiple paths':
    "Ajouter des répertoires à l'espace de travail. Utilisez une virgule pour séparer plusieurs chemins",
  'Show all directories in the workspace':
    "Afficher tous les répertoires de l'espace de travail",
  'set external editor preference': "définir la préférence d'éditeur externe",
  'Select Editor': "Sélectionner l'éditeur",
  'Editor Preference': "Préférence d'éditeur",
  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.':
    'Ces éditeurs sont actuellement pris en charge. Notez que certains éditeurs ne peuvent pas être utilisés en mode bac à sable.',
  'Your preferred editor is:': 'Votre éditeur préféré est :',
  'Manage extensions': 'Gérer les extensions',
  'Manage installed extensions': 'Gérer les extensions installées',
  'Disable an extension': 'Désactiver une extension',
  'Enable an extension': 'Activer une extension',
  'Install an extension from a git repo or local path':
    'Installer une extension depuis un dépôt git ou un chemin local',
  'Uninstall an extension': 'Désinstaller une extension',
  'No extensions installed.': 'Aucune extension installée.',
  'Extension "{{name}}" not found.': 'Extension "{{name}}" introuvable.',
  'No extensions to update.': 'Aucune extension à mettre à jour.',
  'Usage: /extensions install <source>':
    'Utilisation : /extensions install <source>',
  'Installing extension from "{{source}}"...':
    'Installation de l\'extension depuis "{{source}}"...',
  'Extension "{{name}}" installed successfully.':
    'Extension "{{name}}" installée avec succès.',
  'Failed to install extension from "{{source}}": {{error}}':
    'Échec de l\'installation de l\'extension depuis "{{source}}" : {{error}}',
  'Do you want to continue? [Y/n]: ': 'Voulez-vous continuer ? [O/n] : ',
  'Do you want to continue?': 'Voulez-vous continuer ?',
  'Installing extension "{{name}}".':
    'Installation de l\'extension "{{name}}".',
  '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**':
    "**Les extensions peuvent introduire des comportements inattendus. Assurez-vous d'avoir examiné la source de l'extension et de faire confiance à l'auteur.**",
  'This extension will run the following MCP servers:':
    'Cette extension exécutera les MCP servers suivants :',
  local: 'local',
  remote: 'distant',
  'This extension will add the following commands: {{commands}}.':
    'Cette extension ajoutera les commandes suivantes : {{commands}}.',
  'This extension will append info to your QWEN.md context using {{fileName}}':
    'Cette extension ajoutera des informations à votre contexte QWEN.md en utilisant {{fileName}}',
  'This extension will install the following skills:':
    'Cette extension installera les compétences suivantes :',
  'This extension will install the following subagents:':
    'Cette extension installera les sous-agents suivants :',
  'This extension will install the following workflows (JavaScript scripts that can start subagents):':
    'Cette extension installera les workflows suivants (scripts JavaScript pouvant lancer des sous-agents) :',
  'These workflow scripts changed since the installed version: {{names}}.':
    'Ces scripts de workflow ont changé depuis la version installée : {{names}}.',
  'Installation cancelled for "{{name}}".':
    'Installation annulée pour "{{name}}".',
  'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.':
    'Vous installez une extension depuis {{originSource}}. Certaines fonctionnalités peuvent ne pas fonctionner parfaitement avec Qwen Code.',
  '--ref and --auto-update are not applicable for marketplace extensions.':
    '--ref et --auto-update ne sont pas applicables aux extensions du marketplace.',
  'Extension "{{name}}" installed successfully and enabled.':
    'Extension "{{name}}" installée et activée avec succès.',
  'The github URL, local path, or marketplace source (marketplace-url:plugin-name) of the extension to install.':
    "L'URL GitHub, le chemin local ou la source marketplace (marketplace-url:nom-plugin) de l'extension à installer.",
  'The git ref to install from.': 'La référence git depuis laquelle installer.',
  'Enable auto-update for this extension.':
    'Activer la mise à jour automatique pour cette extension.',
  'Enable pre-release versions for this extension.':
    'Activer les versions pré-release pour cette extension.',
  'Acknowledge the security risks of installing an extension and skip the confirmation prompt.':
    "Reconnaître les risques de sécurité liés à l'installation d'une extension et ignorer la confirmation.",
  'The source argument must be provided.':
    "L'argument source doit être fourni.",
  'Extension "{{name}}" successfully uninstalled.':
    'Extension "{{name}}" désinstallée avec succès.',
  'Uninstalls an extension.': 'Désinstalle une extension.',
  'The name or source path of the extension to uninstall.':
    "Le nom ou le chemin source de l'extension à désinstaller.",
  'Please include the name of the extension to uninstall as a positional argument.':
    "Veuillez inclure le nom de l'extension à désinstaller comme argument positionnel.",
  'Enables an extension.': 'Active une extension.',
  'The name of the extension to enable.': "Le nom de l'extension à activer.",
  'The scope to enable the extension in. If not set, will be enabled in all scopes.':
    "La portée dans laquelle activer l'extension. Si non définie, sera activée dans toutes les portées.",
  'Extension "{{name}}" successfully enabled for scope "{{scope}}".':
    'Extension "{{name}}" activée avec succès pour la portée "{{scope}}".',
  'Extension "{{name}}" successfully enabled in all scopes.':
    'Extension "{{name}}" activée avec succès dans toutes les portées.',
  'Invalid scope: {{scope}}. Please use one of {{scopes}}.':
    "Portée invalide : {{scope}}. Veuillez utiliser l'une de : {{scopes}}.",
  'Disables an extension.': 'Désactive une extension.',
  'The name of the extension to disable.':
    "Le nom de l'extension à désactiver.",
  'The scope to disable the extension in.':
    "La portée dans laquelle désactiver l'extension.",
  'Extension "{{name}}" successfully disabled for scope "{{scope}}".':
    'Extension "{{name}}" désactivée avec succès pour la portée "{{scope}}".',
  'Extension "{{name}}" successfully updated: {{oldVersion}} → {{newVersion}}.':
    'Extension "{{name}}" mise à jour avec succès : {{oldVersion}} → {{newVersion}}.',
  'Unable to install extension "{{name}}" due to missing install metadata':
    "Impossible d'installer l'extension \"{{name}}\" en raison de métadonnées d'installation manquantes",
  'Extension "{{name}}" is already up to date.':
    'L\'extension "{{name}}" est déjà à jour.',
  'Updates all extensions or a named extension to the latest version.':
    'Met à jour toutes les extensions ou une extension nommée vers la dernière version.',
  'Update all extensions.': 'Mettre à jour toutes les extensions.',
  'Either an extension name or --all must be provided':
    "Un nom d'extension ou --all doit être fourni",
  'Lists installed extensions.': 'Liste les extensions installées.',
  'Path:': 'Chemin :',
  'Source:': 'Source :',
  'Type:': 'Type :',
  'Ref:': 'Réf :',
  'Release tag:': 'Tag de version :',
  'Enabled (User):': 'Activé (Utilisateur) :',
  'Enabled (Workspace):': 'Activé (Espace de travail) :',
  'Workspaces:': 'Espaces de travail :',
  'Include versioned extensions bound only to other workspaces.':
    "Inclure les extensions versionnées liées uniquement à d'autres espaces de travail.",
  'No extensions active in this workspace. Use --all to see all installed versions.':
    'Aucune extension active dans cet espace de travail. Utilisez --all pour voir toutes les versions installées.',
  'Removes unreferenced versioned extensions.':
    'Supprime les extensions versionnées non référencées.',
  'Checks the Mod in a local extension and lists what runs in Qwen Code.':
    "Vérifie le Mod d'une extension locale et liste ce qui fonctionne dans Qwen Code.",
  'The directory of the extension.': "Le répertoire de l'extension.",
  'Show what would be pruned without modifying disk or store state.':
    "Afficher ce qui serait nettoyé sans modifier le disque ni l'état du magasin.",
  'Drop version bindings whose workspace directory no longer exists on disk before pruning.':
    "Supprimer avant le nettoyage les liaisons de version dont le répertoire d'espace de travail n'existe plus sur le disque.",
  'No unused extension versions to prune.':
    "Aucune version d'extension inutilisée à nettoyer.",
  'Would prune {{count}} stale workspace reference(s).':
    "Nettoierait {{count}} référence(s) d'espace de travail obsolète(s).",
  'Pruned {{count}} stale workspace reference(s).':
    "{{count}} référence(s) d'espace de travail obsolète(s) nettoyée(s).",
  'Would prune {{name}} ({{slot}}) at {{directory}}':
    'Nettoierait {{name}} ({{slot}}) dans {{directory}}',
  'Pruned {{name}} ({{slot}}) at {{directory}}':
    '{{name}} ({{slot}}) nettoyé dans {{directory}}',
  'Version slot shown by extensions list --all, or "primary" for the global install.':
    'Emplacement de version affiché par extensions list --all, ou "primary" pour l\'installation globale.',
  'Extension "{{name}}" matching slot "{{slot}}" not found.':
    "Extension « {{name}} » correspondant à l'emplacement « {{slot}} » introuvable.",
  'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.':
    "Plusieurs extensions correspondent à « {{name}} » et à l'emplacement « {{slot}} ». Utilisez le nom de l'extension.",
  'Install a new version of "{{name}}" with --scope workspace to switch this workspace to it.':
    'Installez une nouvelle version de « {{name}} » avec --scope workspace pour y basculer cet espace de travail.',
  'Context files:': 'Fichiers de contexte :',
  'Skills:': 'Compétences :',
  'Agents:': 'Agents :',
  'Workflows:': 'Workflows :',
  'MCP servers:': 'MCP servers :',
  'Link extension failed to install.':
    "Échec de l'installation de l'extension liée.",
  'Extension "{{name}}" linked successfully and enabled.':
    'Extension "{{name}}" liée et activée avec succès.',
  'Links an extension from a local path. Updates made to the local path will always be reflected.':
    'Lie une extension depuis un chemin local. Les modifications apportées au chemin local seront toujours reflétées.',
  'The name of the extension to link.': "Le nom de l'extension à lier.",
  'Set a specific setting for an extension.':
    'Définir un paramètre spécifique pour une extension.',
  'Name of the extension to configure.': "Nom de l'extension à configurer.",
  'The setting to configure (name or env var).':
    "Le paramètre à configurer (nom ou variable d'environnement).",
  'The scope to set the setting in.':
    'La portée dans laquelle définir le paramètre.',
  'List all settings for an extension.':
    "Lister tous les paramètres d'une extension.",
  'Name of the extension.': "Nom de l'extension.",
  'Extension "{{name}}" has no settings to configure.':
    'L\'extension "{{name}}" n\'a aucun paramètre à configurer.',
  'Settings for "{{name}}":': 'Paramètres pour "{{name}}" :',
  '(workspace)': '(espace de travail)',
  '(workspace default)': '(valeur par défaut de l’espace de travail)',
  '(user)': '(utilisateur)',
  '[not set]': '[non défini]',
  '[value stored in keychain]': '[valeur stockée dans le trousseau]',
  'Value:': 'Valeur :',
  'Manage extension settings.': 'Gérer les paramètres des extensions.',
  'You need to specify a command (set or list).':
    'Vous devez spécifier une commande (set ou list).',

  // ============================================================================
  // Choix de plugin / Marketplace
  // ============================================================================
  'No plugins available in this marketplace.':
    'Aucun plugin disponible dans ce marketplace.',
  'Select a plugin to install from marketplace "{{name}}":':
    'Sélectionnez un plugin à installer depuis le marketplace "{{name}}" :',
  'Plugin selection cancelled.': 'Sélection de plugin annulée.',
  'Select a plugin from "{{name}}"': 'Sélectionner un plugin depuis "{{name}}"',
  'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel':
    'Utilisez ↑↓ ou j/k pour naviguer, Enter pour sélectionner, Escape pour annuler',
  '{{count}} more above': '{{count}} de plus au-dessus',
  '{{count}} more below': '{{count}} de plus en dessous',
  'manage IDE integration': "gérer l'intégration IDE",
  'check status of IDE integration': "vérifier le statut de l'intégration IDE",
  'install required IDE companion for {{ideName}}':
    'installer le compagnon IDE requis pour {{ideName}}',
  'enable IDE integration': "activer l'intégration IDE",
  'disable IDE integration': "désactiver l'intégration IDE",
  'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.':
    "L'intégration IDE n'est pas prise en charge dans votre environnement actuel. Pour utiliser cette fonctionnalité, exécutez Qwen Code dans l'un des IDEs pris en charge : VS Code ou ses dérivés.",
  'Set up GitHub Actions': 'Configurer GitHub Actions',
  'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)':
    'Configurer les raccourcis du terminal pour la saisie multiligne (VS Code, Cursor, Windsurf, Trae)',
  'Please restart your terminal for the changes to take effect.':
    'Veuillez redémarrer votre terminal pour que les modifications prennent effet.',
  'Failed to configure terminal: {{error}}':
    'Échec de la configuration du terminal : {{error}}',
  'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.':
    "Impossible de déterminer le chemin de configuration de {{terminalName}} sur Windows : la variable d'environnement APPDATA n'est pas définie.",
  '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.':
    "{{terminalName}} keybindings.json existe mais n'est pas un tableau JSON valide. Veuillez corriger le fichier manuellement ou le supprimer pour permettre la configuration automatique.",
  'File: {{file}}': 'Fichier : {{file}}',
  'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.':
    "Échec de l'analyse de {{terminalName}} keybindings.json. Le fichier contient du JSON invalide. Veuillez corriger le fichier manuellement ou le supprimer pour permettre la configuration automatique.",
  'Error: {{error}}': 'Erreur : {{error}}',
  'Shift+Enter binding already exists': 'Le raccourci Shift+Enter existe déjà',
  'Ctrl+Enter binding already exists': 'Le raccourci Ctrl+Enter existe déjà',
  'Existing keybindings detected. Will not modify to avoid conflicts.':
    'Raccourcis existants détectés. Aucune modification pour éviter les conflits.',
  'Please check and modify manually if needed: {{file}}':
    'Veuillez vérifier et modifier manuellement si nécessaire : {{file}}',
  'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.':
    'Raccourcis Shift+Enter et Ctrl+Enter ajoutés à {{terminalName}}.',
  'Modified: {{file}}': 'Modifié : {{file}}',
  '{{terminalName}} keybindings already configured.':
    'Raccourcis {{terminalName}} déjà configurés.',
  'Failed to configure {{terminalName}}.':
    'Échec de la configuration de {{terminalName}}.',
  'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).':
    'Votre terminal est déjà configuré pour une expérience optimale avec la saisie multiligne (Shift+Enter et Ctrl+Enter).',

  // ============================================================================
  // Commandes - Hooks
  // ============================================================================
  'Manage Qwen Code hooks': 'Gérer les hooks Qwen Code',
  'List all configured hooks': 'Lister tous les hooks configurés',
  Hooks: 'Hooks',
  'A hook stopped the turn: {{reason}}':
    'Un hook a interrompu le tour : {{reason}}',
  'Loading hooks...': 'Chargement des hooks...',
  'Error loading hooks:': 'Erreur lors du chargement des hooks :',
  'Press Escape to close': 'Appuyez sur Escape pour fermer',
  'Press Escape, Ctrl+C, or Ctrl+D to cancel':
    'Appuyez sur Escape, Ctrl+C ou Ctrl+D pour annuler',
  'Press Space, Enter, or Escape to dismiss':
    'Appuyez sur Space, Enter ou Escape pour ignorer',
  'No hook selected': 'Aucun hook sélectionné',
  'No hook events found.': 'Aucun événement de hook trouvé.',
  '{{count}} hook configured': '{{count}} hook configuré',
  '{{count}} hooks configured': '{{count}} hooks configurés',
  'Reopen this menu to reload hook definitions.':
    'Rouvrez ce menu pour recharger les définitions des hooks.',
  'Hook controls and HTTP security settings require a restart.':
    'Les options de contrôle des hooks et les paramètres de sécurité HTTP nécessitent un redémarrage.',
  'Failed to reload hook definitions: {{error}}':
    'Échec du rechargement des définitions des hooks : {{error}}',
  'Enter to select · Esc to cancel':
    'Enter pour sélectionner · Esc pour annuler',
  'Exit codes:': 'Codes de sortie :',
  'Configured hooks:': 'Hooks configurés :',
  'No hooks configured for this event.':
    'Aucun hook configuré pour cet événement.',
  'To add hooks, edit settings.json directly or ask Qwen.':
    'Pour ajouter des hooks, éditez settings.json directement ou demandez à Qwen.',
  'Enter to select · Esc to go back':
    'Enter pour sélectionner · Esc pour revenir',
  'Hook details': 'Détails du hook',
  'Event:': 'Événement :',
  'Extension:': 'Extension :',
  'Desc:': 'Description :',
  'No hook config selected': 'Aucune configuration de hook sélectionnée',
  'To modify or remove this hook, edit settings.json directly or ask Qwen to help.':
    'Pour modifier ou supprimer ce hook, éditez settings.json directement ou demandez à Qwen.',
  'Hook Configuration - Disabled': 'Configuration du hook - Désactivé',
  'All hooks are currently disabled. You have {{count}} that are not running.':
    "Tous les hooks sont actuellement désactivés. Vous en avez {{count}} qui ne s'exécutent pas.",
  '{{count}} configured hook': '{{count}} hook configuré',
  '{{count}} configured hooks': '{{count}} hooks configurés',
  'When hooks are disabled:': 'Quand les hooks sont désactivés :',
  'No hook commands will execute': "Aucune commande de hook ne s'exécutera",
  'StatusLine will not be displayed': 'La barre de statut ne sera pas affichée',
  'Tool operations will proceed without hook validation':
    "Les opérations d'outils se poursuivront sans validation des hooks",
  'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.':
    'Pour réactiver les hooks, supprimez "disableAllHooks" de settings.json ou demandez à Qwen Code.',
  Project: 'Projet',
  User: 'Utilisateur',
  Skill: 'Compétence',
  System: 'Système',
  Extension: 'Extension',
  'Local Settings': 'Paramètres locaux',
  'User Settings': 'Paramètres utilisateur',
  'System Settings': 'Paramètres système',
  Extensions: 'Extensions',
  'Before tool execution': "Avant l'exécution de l'outil",
  'After tool execution': "Après l'exécution de l'outil",
  'After tool execution fails': "Après l'échec de l'exécution de l'outil",
  'When notifications are sent': 'Quand des notifications sont envoyées',
  'When the user submits a prompt': "Quand l'utilisateur soumet une invite",
  'When a slash command expands into a prompt':
    'Quand une commande slash se développe en invite',
  'When a new session is started': 'Quand une nouvelle session est démarrée',
  'Right before Qwen Code concludes its response':
    'Juste avant que Qwen Code conclue sa réponse',
  'When a subagent (Agent tool call) is started':
    "Quand un sous-agent (appel d'outil Agent) est démarré",
  'Right before a subagent concludes its response':
    "Juste avant qu'un sous-agent conclue sa réponse",
  'Before conversation compaction': 'Avant la compaction de la conversation',
  'When a session is ending': 'Quand une session se termine',
  'When a permission dialog is displayed':
    'Quand un dialogue de permission est affiché',
  'When a new todo item is created': 'Quand un nouvel élément todo est créé',
  'When a todo item is marked as completed':
    'Quand un élément todo est marqué comme terminé',
  'Input to command is JSON of tool call arguments.':
    "L'entrée de la commande est du JSON des arguments d'appel d'outil.",
  'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).':
    "L'entrée de la commande est du JSON avec les champs \"inputs\" (arguments d'appel d'outil) et \"response\" (réponse de l'appel d'outil).",
  'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.':
    "L'entrée de la commande est du JSON avec tool_name, tool_input, tool_use_id, error, error_type, is_interrupt et is_timeout.",
  'Input to command is JSON with notification message and type.':
    "L'entrée de la commande est du JSON avec le message et le type de notification.",
  'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).':
    'L’entrée de la commande est un JSON avec "prompt" (l’invite actuelle liée au modèle) et, facultativement, "submitted_prompt" (la projection textuelle capturée à une frontière de soumission prise en charge).',
  'Input to command is JSON with command_name, command_args, and expanded prompt text.':
    "L'entrée de la commande est du JSON avec command_name, command_args et le texte d'invite développé.",
  'Input to command is JSON with session start source.':
    "L'entrée de la commande est du JSON avec la source de démarrage de session.",
  'Input to command is JSON with session end reason.':
    "L'entrée de la commande est du JSON avec la raison de fin de session.",
  'Input to command is JSON with agent_id and agent_type.':
    "L'entrée de la commande est du JSON avec agent_id et agent_type.",
  'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.':
    "L'entrée de la commande est du JSON avec agent_id, agent_type et agent_transcript_path.",
  'Input to command is JSON with compaction details.':
    "L'entrée de la commande est du JSON avec les détails de compaction.",
  'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.':
    "L'entrée de la commande est du JSON avec tool_name, tool_input et tool_use_id. Sortie JSON avec hookSpecificOutput contenant la décision d'autoriser ou de refuser.",
  'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    "L'entrée de la commande est du JSON avec todo_id, todo_content, todo_status, all_todos et phase. Dans validation, sortie JSON avec decision (allow/block/deny) et reason. Dans postWrite, block/deny est ignoré.",
  'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    "L'entrée de la commande est du JSON avec todo_id, todo_content, previous_status, all_todos et phase. Dans validation, sortie JSON avec decision (allow/block/deny) et reason. Dans postWrite, block/deny est ignoré.",
  'stdout/stderr not shown': 'stdout/stderr non affiché',
  'show stderr to model and continue conversation':
    'afficher stderr au modèle et continuer la conversation',
  'show stderr to user only': "afficher stderr à l'utilisateur uniquement",
  'stdout shown in transcript mode (ctrl+o)':
    'stdout affiché en mode transcription (ctrl+o)',
  'show stderr to model immediately': 'afficher stderr au modèle immédiatement',
  'show stderr to user only but continue with tool call':
    "afficher stderr à l'utilisateur uniquement mais continuer l'appel d'outil",
  'block processing, erase original prompt, and show stderr to user only':
    "bloquer le traitement, effacer l'invite originale et afficher stderr à l'utilisateur uniquement",
  'block expanded prompt submission and show stderr to user only':
    "bloquer l'envoi de l'invite développée et afficher stderr uniquement à l'utilisateur",
  'stdout shown to Qwen': 'stdout affiché à Qwen',
  'show stderr to user only (blocking errors ignored)':
    "afficher stderr à l'utilisateur uniquement (erreurs bloquantes ignorées)",
  'command completes successfully': 'la commande se termine avec succès',
  'stdout shown to subagent': 'stdout affiché au sous-agent',
  'show stderr to subagent and continue having it run':
    'afficher stderr au sous-agent et continuer son exécution',
  'stdout appended as custom compact instructions':
    'stdout ajouté comme instructions compactes personnalisées',
  'block compaction': 'bloquer la compaction',
  'show stderr to user only but continue with compaction':
    "afficher stderr à l'utilisateur uniquement mais continuer la compaction",
  'use hook decision if provided': 'utiliser la décision du hook si fournie',
  'allow todo creation': 'autoriser la création de todo',
  'block todo creation and show reason to model':
    'bloquer la création de todo et afficher la raison au modèle',
  'allow todo completion': 'autoriser la complétion de todo',
  'block todo completion and show reason to model':
    'bloquer la complétion de todo et afficher la raison au modèle',
  'Config not loaded.': 'Configuration non chargée.',
  'Hooks are not enabled. Enable hooks in settings to use this feature.':
    'Les hooks ne sont pas activés. Activez les hooks dans les paramètres pour utiliser cette fonctionnalité.',
  // ============================================================================
  // Commandes - Export de session
  // ============================================================================
  'Export current session message history to a file':
    "Exporter l'historique des messages de la session actuelle vers un fichier",
  'Export session to HTML format': 'Exporter la session au format HTML',
  'Export session to JSON format': 'Exporter la session au format JSON',
  'Export session to JSONL format (one message per line)':
    'Exporter la session au format JSONL (un message par ligne)',
  'Export session to markdown format': 'Exporter la session au format markdown',

  // ============================================================================
  // Commandes - Insights
  // ============================================================================
  'generate personalized programming insights from your chat history':
    'générer des insights de programmation personnalisés depuis votre historique de chat',

  // ============================================================================
  // Commandes - Historique de session
  // ============================================================================
  'Resume a previous session': 'Reprendre une session précédente',
  'Fork the current conversation into a new session':
    'Créer une branche de la conversation actuelle dans une nouvelle session',
  'Spawn a background agent that inherits the full conversation':
    'Lancer un agent en arrière-plan qui hérite de toute la conversation',
  'Please provide a directive. Usage: /fork <directive>':
    'Veuillez fournir une directive. Utilisation : /fork <directive>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    "Impossible de créer un fork pendant qu'une réponse ou un appel d'outil est en cours. Attendez la fin ou traitez l'appel d'outil en attente.",
  'Cannot fork before the first conversation turn.':
    'Impossible de créer un fork avant le premier tour de conversation.',
  'The agent tool is unavailable; cannot fork.':
    "L'outil agent est indisponible ; impossible de créer un fork.",
  'Failed to launch fork: {{error}}': 'Échec du lancement du fork : {{error}}',
  'User launched a background fork via /fork: {{directive}}':
    "L'utilisateur a lancé un fork en arrière-plan via /fork : {{directive}}",
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.':
    "Fork lancé dans un agent en arrière-plan. Il hérite de cette conversation et s'exécute sans bloquer — suivez-le dans le panneau des tâches en arrière-plan ; il fera un rapport une fois terminé.",
  'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    "Impossible de créer une branche pendant qu'une réponse ou un appel d'outil est en cours. Attendez la fin ou traitez l'appel d'outil en attente.",
  'No conversation to branch.':
    'Aucune conversation à dupliquer dans une branche.',
  'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested':
    "Restaurer un appel d'outil. Cela réinitialisera la conversation et l'historique des fichiers à l'état où il se trouvait lors de la suggestion de l'appel d'outil",
  'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.':
    'Impossible de détecter le type de terminal. Terminaux pris en charge : VS Code, Cursor, Windsurf et Trae.',
  'Terminal "{{terminal}}" is not supported yet.':
    'Le terminal "{{terminal}}" n\'est pas encore pris en charge.',

  // ============================================================================
  // Commandes - Langue
  // ============================================================================
  'Invalid language. Available: {{options}}':
    'Langue invalide. Disponibles : {{options}}',
  'Language subcommands do not accept additional arguments.':
    "Les sous-commandes de langue n'acceptent pas d'arguments supplémentaires.",
  'Current UI language: {{lang}}': "Langue de l'interface actuelle : {{lang}}",
  'Current LLM output language: {{lang}}':
    'Langue de sortie LLM actuelle : {{lang}}',
  'Set UI language': "Définir la langue de l'interface",
  'Set LLM output language': 'Définir la langue de sortie LLM',
  'Usage: /language ui [{{options}}]':
    'Utilisation : /language ui [{{options}}]',
  'Usage: /language output <language>':
    'Utilisation : /language output <langue>',
  'Example: /language output 中文': 'Exemple : /language output 中文',
  'Example: /language output English': 'Exemple : /language output English',
  'Example: /language output 日本語': 'Exemple : /language output 日本語',
  'UI language changed to {{lang}}':
    "Langue de l'interface changée en {{lang}}",
  'LLM output language set to {{lang}}':
    'Langue de sortie LLM définie sur {{lang}}',
  'Please restart the application for the changes to take effect.':
    "Veuillez redémarrer l'application pour que les modifications prennent effet.",
  'Failed to generate LLM output language rule file: {{error}}':
    'Échec de la génération du fichier de règle de langue de sortie LLM : {{error}}',
  'Invalid command. Available subcommands:':
    'Commande invalide. Sous-commandes disponibles :',
  'Available subcommands:': 'Sous-commandes disponibles :',
  'To request additional UI language packs, please open an issue on GitHub.':
    "Pour demander des packs de langue d'interface supplémentaires, veuillez ouvrir un ticket sur GitHub.",
  'Available options:': 'Options disponibles :',
  'Set UI language to {{name}}':
    "Définir la langue de l'interface sur {{name}}",

  // ============================================================================
  // Commandes - Mode d'approbation
  // ============================================================================
  'Tool Approval Mode': "Mode d'approbation des outils",
  'Analyze only, do not modify files or execute commands':
    'Analyser uniquement, ne pas modifier les fichiers ni exécuter des commandes',
  'Require approval for file edits or shell commands':
    "Demander l'approbation pour les modifications de fichiers ou les commandes shell",
  'Automatically approve file edits':
    'Approuver automatiquement les modifications de fichiers',
  'Use classifier to automatically approve safe tool calls':
    'Utiliser le classificateur pour approuver automatiquement les appels d’outils sûrs',
  'Automatically approve all tools':
    'Approuver automatiquement tous les outils',
  'Workspace approval mode exists and takes priority. User-level change will have no effect.':
    "Un mode d'approbation d'espace de travail existe et a la priorité. La modification au niveau utilisateur n'aura aucun effet.",
  'Apply To': 'Appliquer à',
  'Workspace Settings': "Paramètres de l'espace de travail",
  'Open MCP management dialog': 'Ouvrir le dialogue de gestion MCP',
  'Could not retrieve tool registry.':
    'Impossible de récupérer le registre des outils.',
  "Successfully authenticated and refreshed tools for '{{name}}'.":
    "Authentification réussie et outils actualisés pour '{{name}}'.",
  "Re-discovering tools from '{{name}}'...":
    "Redécouverte des outils depuis '{{name}}'...",
  "Discovered {{count}} tool(s) from '{{name}}'.":
    "{{count}} outil(s) découvert(s) depuis '{{name}}'.",
  'Authentication complete. Returning to server details...':
    'Authentification terminée. Retour aux détails du serveur...',
  'Authentication successful.': 'Authentification réussie.',
  // ============================================================================
  // Boîte de dialogue de gestion MCP
  // ============================================================================
  'Manage MCP servers': 'Gérer les MCP servers',
  'Server Detail': 'Détail du serveur',
  Tools: 'Outils',
  'Tool Detail': "Détail de l'outil",
  'Loading...': 'Chargement...',
  'Unknown step': 'Étape inconnue',
  'Esc to back': 'Esc pour revenir',
  '↑↓ to navigate · Enter to select · Esc to close':
    '↑↓ pour naviguer · Enter pour sélectionner · Esc pour fermer',
  '↑↓ to navigate · Enter to select · Esc to back':
    '↑↓ pour naviguer · Enter pour sélectionner · Esc pour revenir',
  '↑↓ to navigate · Enter to confirm · Esc to back':
    '↑↓ pour naviguer · Enter pour confirmer · Esc pour revenir',
  'User Settings (global)': 'Paramètres utilisateur (global)',
  'Workspace Settings (project-specific)':
    'Paramètres espace de travail (spécifique au projet)',
  'Disable server:': 'Désactiver le serveur :',
  'Select where to add the server to the exclude list:':
    "Sélectionnez où ajouter le serveur à la liste d'exclusion :",
  'Press Enter to confirm, Esc to cancel':
    'Appuyez sur Enter pour confirmer, Esc pour annuler',
  'View tools': 'Voir les outils',
  Reconnect: 'Reconnecter',
  Enable: 'Activer',
  Disable: 'Désactiver',
  Authenticate: 'Authentifier',
  'Re-authenticate': 'Réauthentifier',
  'Clear Authentication': "Effacer l'authentification",
  'Server:': 'Serveur :',
  'Command:': 'Commande :',
  'Working Directory:': 'Répertoire de travail :',
  'No server selected': 'Aucun serveur sélectionné',
  prompts: 'invites',
  'Error:': 'Erreur :',
  tool: 'outil',
  tools: 'outils',
  connected: 'connecté',
  connecting: 'connexion en cours',
  disconnected: 'déconnecté',
  'User MCPs': 'MCPs utilisateur',
  'Project MCPs': 'MCPs projet',
  'Extension MCPs': "MCPs d'extension",
  server: 'serveur',
  servers: 'serveurs',
  'Add MCP servers to your settings to get started.':
    'Ajoutez des MCP servers à vos paramètres pour commencer.',
  'Run qwen --debug to see error logs':
    "Exécutez qwen --debug pour voir les journaux d'erreurs",
  'OAuth Authentication': 'Authentification OAuth',
  'Authenticating... Please complete the login in your browser.':
    'Authentification... Veuillez compléter la connexion dans votre navigateur.',
  'No tools available for this server.':
    'Aucun outil disponible pour ce serveur.',
  destructive: 'destructif',
  'read-only': 'lecture seule',
  'open-world': 'monde ouvert',
  idempotent: 'idempotent',
  'Tools for {{serverName}}': 'Outils pour {{serverName}}',
  '{{current}}/{{total}}': '{{current}}/{{total}}',
  required: 'requis',
  Parameters: 'Paramètres',
  'No tool selected': 'Aucun outil sélectionné',
  Server: 'Serveur',
  '{{count}} invalid tools': '{{count}} outils invalides',
  invalid: 'invalide',
  'invalid: {{reason}}': 'invalide : {{reason}}',
  'missing name': 'nom manquant',
  'missing description': 'description manquante',
  '(unnamed)': '(sans nom)',
  'Warning: This tool cannot be called by the LLM':
    'Avertissement : Cet outil ne peut pas être appelé par le LLM',
  Reason: 'Raison',
  'Tools must have both name and description to be used by the LLM.':
    'Les outils doivent avoir un nom et une description pour être utilisés par le LLM.',
  // ===========================================================
  // Commandes - Résumé
  // ============================================================================
  'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md':
    "Générer un résumé du projet et l'enregistrer dans .qwen/PROJECT_SUMMARY.md",
  'No chat client available to generate summary.':
    'Aucun client de chat disponible pour générer le résumé.',
  'Already generating summary, wait for previous request to complete':
    'Génération de résumé déjà en cours, attendez que la demande précédente se termine',
  'No conversation found to summarize.':
    'Aucune conversation trouvée à résumer.',
  'Summary path already exists and is not a generated summary: {{path}}':
    "Le chemin du résumé existe déjà et n'est pas un résumé généré : {{path}}",
  'Summary path must be within the project root.':
    'Le chemin du résumé doit se trouver dans la racine du projet.',
  'Summary path resolves to an existing directory: {{path}}':
    'Le chemin du résumé correspond à un répertoire existant : {{path}}',
  'Summary path ends with a separator but is an existing file: {{path}}':
    'Le chemin du résumé se termine par un séparateur mais est un fichier existant : {{path}}',
  'Failed to generate project context summary: {{error}}':
    'Échec de la génération du résumé du contexte du projet : {{error}}',
  'Saved project summary to {{filePathForDisplay}}.':
    'Résumé du projet enregistré dans {{filePathForDisplay}}.',
  'Saving project summary...': 'Enregistrement du résumé du projet...',
  'Generating project summary...': 'Génération du résumé du projet...',
  'Processing summary...': 'Traitement du résumé...',
  'Project summary generated and saved successfully!':
    'Le résumé du projet a été généré et enregistré avec succès !',
  'Saved to: {{filePath}}': 'Enregistré dans : {{filePath}}',
  'Failed to generate summary - no text content received from LLM response':
    'Échec de la génération du résumé - aucun contenu texte reçu de la réponse LLM',

  // ============================================================================
  // Commandes - Modèle
  // ============================================================================
  'Switch the model for this session (--fast for suggestion model, [model-id] to switch immediately).':
    'Changer le modèle pour cette session (--fast pour le modèle de suggestion)',
  'Set a lighter model for prompt suggestions and speculative execution':
    "Définir un modèle plus léger pour les suggestions d'invite et l'exécution spéculative",
  'Content generator configuration not available.':
    'Configuration du générateur de contenu non disponible.',
  'Authentication type not available.':
    "Type d'authentification non disponible.",
  'No models available for the current authentication type ({{authType}}).':
    "Aucun modèle disponible pour le type d'authentification actuel ({{authType}}).",
  // Needs translation
  ' (not in model registry)': ' (not in model registry)',

  // ============================================================================
  // Commandes - Effacer
  // ============================================================================
  'Starting a new session, resetting chat, and clearing terminal.':
    "Démarrage d'une nouvelle session, réinitialisation du chat et effacement du terminal.",
  'Starting a new session and clearing.':
    "Démarrage d'une nouvelle session et effacement.",

  // ============================================================================
  // Commandes - Compresser
  // ============================================================================
  'Already compressing, wait for previous request to complete':
    'Compression déjà en cours, attendez que la demande précédente se termine',
  'Failed to compress chat history.':
    "Échec de la compression de l'historique du chat.",
  'Failed to compress chat history: {{error}}':
    "Échec de la compression de l'historique du chat : {{error}}",
  'Compressing chat history': "Compression de l'historique du chat",
  'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.':
    "L'historique du chat a été compressé de {{originalTokens}} à {{newTokens}} tokens.",
  'Compression was not beneficial for this history size.':
    "La compression n'était pas bénéfique pour cette taille d'historique.",
  'Chat history compression did not reduce size. This may indicate issues with the compression prompt.':
    "La compression de l'historique du chat n'a pas réduit la taille. Cela peut indiquer des problèmes avec l'invite de compression.",
  'Could not compress chat history due to a token counting error.':
    "Impossible de compresser l'historique du chat en raison d'une erreur de comptage de tokens.",
  'Could not compress chat history because the compression summary was empty.':
    "Impossible de compresser l'historique du chat, car le résumé de compression était vide.",
  'Could not compress chat history because the compression summary was truncated.':
    "Impossible de compresser l'historique du chat, car le résumé de compression a été tronqué.",
  'Could not compress chat history due to an API error.':
    "Impossible de compresser l'historique du chat en raison d'une erreur d'API.",
  'Could not compress chat history due to an API error: {{detail}}.':
    "Impossible de compresser l'historique du chat en raison d'une erreur d'API : {{detail}}.",
  'Could not compress chat history because it is too large for the context window.':
    "Impossible de compresser l'historique du chat : il est trop volumineux pour la fenêtre de contexte.",
  // ============================================================================
  // Commandes - Répertoire
  // ============================================================================
  'Configuration is not available.': 'Configuration non disponible.',
  'Please provide at least one path to add.':
    'Veuillez fournir au moins un chemin à ajouter.',
  'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.':
    "La commande /directory add n'est pas prise en charge dans les profils de bac à sable restrictifs. Utilisez plutôt --include-directories lors du démarrage de la session.",
  "Error adding '{{path}}': {{error}}":
    "Erreur lors de l'ajout de '{{path}}' : {{error}}",
  'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}':
    "Fichiers QWEN.md ajoutés avec succès depuis les répertoires suivants s'ils existent :\n- {{directories}}",
  'Error refreshing memory: {{error}}':
    "Erreur lors de l'actualisation de la mémoire : {{error}}",
  'Successfully added directories:\n- {{directories}}':
    'Répertoires ajoutés avec succès :\n- {{directories}}',
  'Current workspace directories:\n{{directories}}':
    "Répertoires actuels de l'espace de travail :\n{{directories}}",

  // ============================================================================
  // Commandes - Documentation
  // ============================================================================
  'Please open the following URL in your browser to view the documentation:\n{{url}}':
    "Veuillez ouvrir l'URL suivante dans votre navigateur pour voir la documentation :\n{{url}}",
  'Opening documentation in your browser: {{url}}':
    'Ouverture de la documentation dans votre navigateur : {{url}}',

  // ============================================================================
  // Boîtes de dialogue - Confirmation d'outil
  // ============================================================================
  'Do you want to proceed?': 'Voulez-vous continuer ?',
  'Yes, allow once': 'Oui, autoriser une fois',
  'Allow always': 'Toujours autoriser',
  Yes: 'Oui',
  No: 'Non',
  'No (esc)': 'Non (échap)',
  'Modify in progress:': 'Modification en cours :',
  'Save and close external editor to continue':
    "Enregistrez et fermez l'éditeur externe pour continuer",
  'Apply this change?': 'Appliquer cette modification ?',
  'Yes, allow always': 'Oui, toujours autoriser',
  'Modify with external editor': "Modifier avec l'éditeur externe",
  'No, suggest changes (esc)': 'Non, suggérer des modifications (échap)',
  "Allow execution of: '{{command}}'?":
    "Autoriser l'exécution de : '{{command}}' ?",
  'Always allow in this project': 'Toujours autoriser dans ce projet',
  'Always allow {{action}} in this project':
    'Toujours autoriser {{action}} dans ce projet',
  'Always allow for this user': 'Toujours autoriser pour cet utilisateur',
  'Always allow {{action}} for this user':
    'Toujours autoriser {{action}} pour cet utilisateur',
  'Yes, restore previous mode ({{mode}})':
    'Oui, restaurer le mode précédent ({{mode}})',
  'Yes, and auto-accept edits':
    'Oui, et accepter automatiquement les modifications',
  'Yes, and manually approve edits':
    'Oui, et approuver manuellement les modifications',
  'No, keep planning (esc)': 'Non, continuer la planification (échap)',
  'URLs to fetch:': 'URLs à récupérer :',
  'MCP Server: {{server}}': 'MCP Server : {{server}}',
  'Tool: {{tool}}': 'Outil : {{tool}}',
  'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?':
    'Autoriser l\'exécution de MCP tool "{{tool}}" depuis MCP server "{{server}}" ?',
  // ============================================================================
  // Boîtes de dialogue - Confirmation shell
  // ============================================================================
  'Shell Command Execution': 'Exécution de commande shell',
  'A custom command wants to run the following shell commands:':
    'Une commande personnalisée veut exécuter les commandes shell suivantes :',
  // ============================================================================
  // Boîtes de dialogue - Bienvenue
  // ============================================================================
  'Current Plan:': 'Plan actuel :',
  'Progress: {{done}}/{{total}} tasks completed':
    'Progression : {{done}}/{{total}} tâches terminées',
  ', {{inProgress}} in progress': ', {{inProgress}} en cours',
  'Pending Tasks:': 'Tâches en attente :',
  'What would you like to do?': 'Que souhaitez-vous faire ?',
  'Choose how to proceed with your session:':
    'Choisissez comment poursuivre votre session :',
  'Start new chat session': 'Démarrer une nouvelle session de chat',
  'Continue previous conversation': 'Continuer la conversation précédente',
  'Welcome back! (Last updated: {{timeAgo}})':
    'Bon retour ! (Dernière mise à jour : {{timeAgo}})',
  'Overall Goal:': 'Objectif global :',
  'Connect a Provider': 'Connecter un fournisseur',
  'You must connect a provider to proceed. Press Ctrl+C again to exit.':
    'Vous devez connecter un fournisseur pour continuer. Appuyez à nouveau sur Ctrl+C pour quitter.',
  'Terms of Services and Privacy Notice':
    "Conditions d'utilisation et avis de confidentialité",
  'Qwen OAuth': 'Qwen OAuth',
  'Discontinued — switch to Coding Plan or API Key':
    'Abandonné — passez à Coding Plan ou API Key',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select Coding Plan or API Key instead.':
    'Le niveau gratuit Qwen OAuth a été abandonné le 2026-04-15. Veuillez sélectionner Coding Plan ou API Key.',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.':
    "Le niveau gratuit de Qwen OAuth a été abandonné le 2026-04-15. Veuillez sélectionner un modèle d'un autre fournisseur ou exécuter /auth pour changer.",
  '\n⚠ Qwen OAuth free tier was discontinued on 2026-04-15. Please select another option.\n':
    '\n⚠ Le niveau gratuit Qwen OAuth a été abandonné le 2026-04-15. Veuillez sélectionner une autre option.\n',
  'Paid \u00B7 Up to 6,000 requests/5 hrs \u00B7 All Alibaba Cloud Coding Plan Models':
    "Payant · Jusqu'à 6 000 requêtes/5h · Tous les modèles Alibaba Cloud Coding Plan",
  'Alibaba Cloud Coding Plan': 'Alibaba Cloud Coding Plan',
  'Bring your own API key': 'Apportez votre propre API Key',
  'Browser-based authentication with third-party providers (e.g. OpenRouter, ModelScope)':
    'Authentification basée sur le navigateur avec des fournisseurs tiers (par exemple OpenRouter, ModelScope)',
  'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.':
    "L'authentification est imposée à {{enforcedType}}, mais vous utilisez actuellement {{currentType}}.",
  'Qwen OAuth Authentication': 'Authentification Qwen OAuth',
  'Please visit this URL to authorize:':
    'Veuillez visiter cette URL pour autoriser :',
  'Waiting for authorization': "En attente d'autorisation",
  'Time remaining:': 'Temps restant :',
  'Qwen OAuth Authentication Timeout': "Délai d'authentification Qwen OAuth",
  'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.':
    "Token OAuth expiré (plus de {{seconds}} secondes). Veuillez sélectionner à nouveau la méthode d'authentification.",
  'Press any key to return to authentication type selection.':
    "Appuyez sur n'importe quelle touche pour revenir à la sélection du type d'authentification.",
  'Waiting for Qwen OAuth authentication...':
    "En attente de l'authentification Qwen OAuth...",
  'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.':
    "API Key manquante pour l'authentification compatible OpenAI. Définissez settings.security.auth.apiKey ou la variable d'environnement {{envKeyHint}}.",
  '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.':
    "Variable d'environnement {{envKeyHint}} introuvable. Veuillez la définir dans votre fichier .env ou les variables d'environnement.",
  '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.':
    "Variable d'environnement {{envKeyHint}} introuvable (ou définissez settings.security.auth.apiKey). Veuillez la définir dans votre fichier .env ou les variables d'environnement.",
  'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.':
    "API Key manquante pour l'authentification compatible OpenAI. Définissez la variable d'environnement {{envKeyHint}}.",
  'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.':
    'Le fournisseur Anthropic manque le baseUrl requis dans modelProviders[].baseUrl.',
  'ANTHROPIC_BASE_URL environment variable not found.':
    "Variable d'environnement ANTHROPIC_BASE_URL introuvable.",
  'Invalid auth method selected.':
    "Méthode d'authentification invalide sélectionnée.",
  'Failed to authenticate. Message: {{message}}':
    "Échec de l'authentification. Message : {{message}}",
  'Authenticated successfully with {{authType}} credentials.':
    'Authentification réussie avec les identifiants {{authType}}.',
  'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}':
    'Valeur QWEN_DEFAULT_AUTH_TYPE invalide : "{{value}}". Valeurs valides : {{validValues}}',
  // ============================================================================
  // Boîtes de dialogue - Modèle
  // ============================================================================
  'Select Model': 'Sélectionner un modèle',
  ' (this project)': ' (ce projet)',
  ' (global)': ' (global)',
  'Persist the model selection to the project settings (workspace scope)':
    'Persister la sélection du modèle dans les paramètres du projet (étendue workspace)',
  'Persist the model selection to the user settings (global scope)':
    'Persister la sélection du modèle dans les paramètres utilisateur (étendue globale)',
  'API Key': 'API Key',
  '(default)': '(par défaut)',
  '(not set)': '(non défini)',
  Modality: 'Modalité',
  'Context Window': 'Fenêtre de contexte',
  text: 'texte',
  'text-only': 'texte uniquement',
  image: 'image',
  pdf: 'pdf',
  audio: 'audio',
  video: 'vidéo',
  'not set': 'non défini',
  none: 'aucun',
  unknown: 'inconnu',
  // ============================================================================
  // Boîtes de dialogue - Permissions
  // ============================================================================
  'Manage folder trust settings':
    'Gérer les paramètres de confiance des dossiers',
  'Manage permission rules': 'Gérer les permission rules',
  Allow: 'Autoriser',
  Ask: 'Demander',
  Deny: 'Refuser',
  Workspace: 'Espace de travail',
  "Qwen Code won't ask before using allowed tools.":
    "Qwen Code ne demandera pas avant d'utiliser les outils autorisés.",
  'Qwen Code will ask before using these tools.':
    "Qwen Code demandera avant d'utiliser ces outils.",
  'Qwen Code is not allowed to use denied tools.':
    "Qwen Code n'est pas autorisé à utiliser les outils refusés.",
  'Manage trusted directories for this workspace.':
    'Gérer les répertoires de confiance pour cet espace de travail.',
  'Any use of the {{tool}} tool': "Toute utilisation de l'outil {{tool}}",
  "{{tool}} commands matching '{{pattern}}'":
    "Commandes {{tool}} correspondant à '{{pattern}}'",
  'From user settings': 'Depuis les paramètres utilisateur',
  'From project settings': 'Depuis les paramètres du projet',
  'From session': 'Depuis la session',
  'Project settings': 'Paramètres du projet',
  'Checked in at .qwen/settings.json': 'Validé dans .qwen/settings.json',
  'User settings': 'Paramètres utilisateur',
  'Saved in at ~/.qwen/settings.json': 'Enregistré dans ~/.qwen/settings.json',
  'Add a new rule…': 'Ajouter une nouvelle règle…',
  'Add {{type}} permission rule': 'Ajouter {{type}} permission rule',
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    "Les permission rules sont un nom d'outil, suivi optionnellement d'un spécificateur entre parenthèses.",
  'e.g.,': 'ex.,',
  or: 'ou',
  'Enter permission rule…': 'Entrer une permission rule…',
  'Enter to submit · Esc to cancel': 'Enter pour soumettre · Esc pour annuler',
  'Where should this rule be saved?':
    'Où cette règle doit-elle être enregistrée ?',
  'Enter to confirm · Esc to cancel': 'Enter pour confirmer · Esc pour annuler',
  'Delete {{type}} rule?': 'Supprimer la règle {{type}} ?',
  'Are you sure you want to delete this permission rule?':
    'Êtes-vous sûr de vouloir supprimer cette permission rule ?',
  'Permissions:': 'Permissions :',
  '(←/→ or tab to cycle)': '(←/→ ou Tab pour cycler)',
  'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel':
    'Appuyez sur ↑↓ pour naviguer · Enter pour sélectionner · Tapez pour rechercher · Esc pour annuler',
  'Search…': 'Rechercher…',
  'Add directory…': 'Ajouter un répertoire…',
  'Add directory to workspace': "Ajouter un répertoire à l'espace de travail",
  'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.':
    "Qwen Code peut lire les fichiers dans l'espace de travail et effectuer des modifications lorsque l'acceptation automatique est activée.",
  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    "Qwen Code pourra lire les fichiers dans ce répertoire et effectuer des modifications lorsque l'acceptation automatique est activée.",
  'Enter the path to the directory:': 'Entrez le chemin vers le répertoire :',
  'Enter directory path…': 'Entrez le chemin du répertoire…',
  'Tab to complete · Enter to add · Esc to cancel':
    'Tab pour compléter · Enter pour ajouter · Esc pour annuler',
  'Remove directory?': 'Supprimer le répertoire ?',
  'Are you sure you want to remove this directory from the workspace?':
    "Êtes-vous sûr de vouloir supprimer ce répertoire de l'espace de travail ?",
  '  (Original working directory)': "  (Répertoire de travail d'origine)",
  '  (from settings)': '  (depuis les paramètres)',
  'Directory does not exist.': "Le répertoire n'existe pas.",
  'Path is not a directory.': "Le chemin n'est pas un répertoire.",
  'This directory is already in the workspace.':
    "Ce répertoire est déjà dans l'espace de travail.",
  'Already covered by existing directory: {{dir}}':
    'Déjà couvert par le répertoire existant : {{dir}}',

  // ============================================================================
  // Barre de statut
  // ============================================================================
  'Using:': 'Utilisation :',
  '{{count}} open file': '{{count}} fichier ouvert',
  '{{count}} open files': '{{count}} fichiers ouverts',
  '(ctrl+g to view)': '(ctrl+g pour afficher)',
  '{{count}} {{name}} file': '{{count}} fichier {{name}}',
  '{{count}} {{name}} files': '{{count}} fichiers {{name}}',
  '{{count}} MCP server': '{{count}} MCP server',
  '{{count}} MCP servers': '{{count}} MCP servers',
  '{{count}} Blocked': '{{count}} bloqué(s)',
  '(ctrl+t to view)': '(ctrl+t pour afficher)',
  '(ctrl+t to toggle)': '(ctrl+t pour basculer)',
  'Press Ctrl+C again to exit.': 'Appuyez à nouveau sur Ctrl+C pour quitter.',
  'Press Ctrl+D again to exit.': 'Appuyez à nouveau sur Ctrl+D pour quitter.',
  'Press Esc again to clear.': 'Appuyez à nouveau sur Esc pour effacer.',

  // ============================================================================
  // Statut MCP
  // ============================================================================
  'No MCP servers configured.': 'Aucun MCP servers configuré.',
  '◌ MCP servers are starting up ({{count}} initializing)...':
    '◌ Les MCP servers démarrent ({{count}} en initialisation)...',
  'Note: First startup may take longer. Tool availability will update automatically.':
    'Remarque : Le premier démarrage peut prendre plus de temps. La disponibilité des outils se mettra à jour automatiquement.',
  'Configured MCP servers:': 'MCP servers configurés :',
  Ready: 'Prêt',
  'Starting... (first startup may take longer)':
    'Démarrage... (le premier démarrage peut prendre plus de temps)',
  Disconnected: 'Déconnecté',
  '{{count}} tool': '{{count}} outil',
  '{{count}} tools': '{{count}} outils',
  '{{count}} prompt': '{{count}} invite',
  '{{count}} prompts': '{{count}} invites',
  '(from {{extensionName}})': '(depuis {{extensionName}})',
  OAuth: 'OAuth',
  'OAuth expired': 'OAuth expiré',
  'OAuth not authenticated': 'OAuth non authentifié',
  'tools and prompts will appear when ready':
    'les outils et invites apparaîtront quand prêts',
  '{{count}} tools cached': '{{count}} outils mis en cache',
  'Tools:': 'Outils :',
  'Parameters:': 'Paramètres :',
  'Prompts:': 'Invites :',
  'Resources:': 'Ressources :',
  Blocked: 'Bloqué',
  '★ Tips:': '★ Conseils :',
  Use: 'Utilisez',
  'to show server and tool descriptions':
    'pour afficher les descriptions des serveurs et des outils',
  'to show tool parameter schemas': 'pour afficher les tool parameter schemas',
  'to hide descriptions': 'pour masquer les descriptions',
  'to authenticate with OAuth-enabled servers':
    'pour authentifier avec des serveurs compatibles OAuth',
  Press: 'Appuyez sur',
  'to toggle tool descriptions on/off':
    'pour activer/désactiver les descriptions des outils',
  "Starting OAuth authentication for MCP server '{{name}}'...":
    "Démarrage de l'authentification OAuth pour MCP server '{{name}}'...",
  // ============================================================================
  // Conseils de démarrage
  // ============================================================================
  'Tips:': 'Conseils :',
  'Use /compress when the conversation gets long to summarize history and free up context.':
    "Utilisez /compress quand la conversation devient longue pour résumer l'historique et libérer le contexte.",
  'Start a fresh idea with /clear or /new; the previous session stays available in history.':
    "Commencez une nouvelle idée avec /clear ou /new ; la session précédente reste disponible dans l'historique.",
  'Use /bug to submit issues to the maintainers when something goes off.':
    'Utilisez /bug pour soumettre des problèmes aux mainteneurs quand quelque chose ne va pas.',
  'Switch auth type quickly with /auth.':
    "Changez rapidement le type d'authentification avec /auth.",
  'You can run any shell commands from Qwen Code using ! (e.g. !ls).':
    "Vous pouvez exécuter n'importe quelle commande shell depuis Qwen Code en utilisant ! (ex. !ls).",
  'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.':
    'Tapez / pour ouvrir le menu des commandes ; Tab autocompléte les commandes slash et les invites sauvegardées.',
  'You can resume a previous conversation by running qwen --continue or qwen --resume.':
    'Vous pouvez reprendre une conversation précédente en exécutant qwen --continue ou qwen --resume.',
  'You can switch permission mode quickly with Shift+Tab or /approval-mode.':
    'Vous pouvez changer rapidement le mode de permission avec Shift+Tab ou /approval-mode.',
  'You can switch permission mode quickly with Tab or /approval-mode.':
    'Vous pouvez changer rapidement le mode de permission avec Tab ou /approval-mode.',
  'Try /insight to generate personalized insights from your chat history.':
    'Essayez /insight pour générer des insights personnalisés depuis votre historique de chat.',

  // ============================================================================
  // Écran de sortie / Stats
  // ============================================================================
  'Agent powering down. Goodbye!': "Agent en cours d'arrêt. Au revoir !",
  'To continue this session, run': 'Pour continuer cette session, exécutez',
  'Interaction Summary': "Résumé de l'interaction",
  'Session ID:': 'ID de session :',
  'Tool Calls:': "Appels d'outils :",
  'Success Rate:': 'Taux de succès :',
  'User Agreement:': "Accord de l'utilisateur :",
  reviewed: 'révisé',
  'Code Changes:': 'Modifications du code :',
  Performance: 'Performance',
  'Generation Metrics': 'Métriques de génération',
  'Latest Request': 'Dernière requête',
  'Generation Time': 'Temps de génération',
  'Average TTFT': 'TTFT moyen',
  'Session TPS': 'TPS de la session',
  'Wall Time:': 'Temps réel :',
  'Agent Active:': 'Agent actif :',
  'API Time:': 'Temps API :',
  'Tool Time:': "Temps d'outil :",
  'Session Stats': 'Stats de session',
  'Model Usage': 'Utilisation du modèle',
  Reqs: 'Req.',
  'Input Tokens': "Tokens d'entrée",
  'Output Tokens': 'Tokens de sortie',
  'Output (incl. Reasoning)': 'Sortie (avec raisonnement)',
  'Savings Highlight:': 'Économies notables :',
  'of input tokens were served from the cache, reducing costs.':
    "des tokens d'entrée ont été servis depuis le cache, réduisant les coûts.",
  'Tip: For a full token breakdown, run `/stats model`.':
    'Conseil : Pour une décomposition complète des tokens, exécutez `/stats model`.',
  'Model Stats For Nerds': 'Stats du modèle pour les geeks',
  'Tool Stats For Nerds': 'Stats des outils pour les geeks',
  Metric: 'Métrique',
  API: 'API',
  Requests: 'Requêtes',
  Errors: 'Erreurs',
  'Avg Latency': 'Latence moyenne',
  Total: 'Total',
  Prompt: 'Invite',
  Cached: 'En cache',
  Thoughts: 'Réflexions',
  Output: 'Sortie',
  'No API calls have been made in this session.':
    "Aucun appel API n'a été effectué dans cette session.",
  'Tool Name': "Nom de l'outil",
  Calls: 'Appels',
  'Success Rate': 'Taux de succès',
  'Avg Duration': 'Durée moyenne',
  'User Decision Summary': "Résumé des décisions de l'utilisateur",
  'Total Reviewed Suggestions:': 'Total des suggestions révisées :',
  ' » Accepted:': ' » Acceptées :',
  ' » Rejected:': ' » Rejetées :',
  ' » Modified:': ' » Modifiées :',
  ' Overall Agreement Rate:': " Taux d'accord global :",
  'No tool calls have been made in this session.':
    "Aucun appel d'outil n'a été effectué dans cette session.",
  'Session start time is unavailable, cannot calculate stats.':
    "L'heure de début de session est indisponible, impossible de calculer les stats.",
  Activity: 'Activité',
  Efficiency: 'Efficacité',
  Today: "Aujourd'hui",
  'Token Trend': 'Tendance Tokens',
  'Cache Hit Rate': 'Taux de cache',
  'Tool Success': 'Succès outils',
  'Tool Leaderboard': 'Classement outils',
  Time: 'Temps',
  Success: 'Succès',
  Cache: 'Cache',
  Latency: 'Latence',
  'Code Impact': 'Impact code',
  net: 'net',
  streak: 'série',
  best: 'record',

  // ============================================================================
  // Migration de format de commande
  // ============================================================================
  'Command Format Migration': 'Migration du format de commande',
  'Found {{count}} TOML command file:':
    'Trouvé {{count}} fichier de commande TOML :',
  'Found {{count}} TOML command files:':
    'Trouvé {{count}} fichiers de commande TOML :',
  'Current tasks': 'Tâches actuelles',
  'Background tasks': 'Tâches en arrière-plan',
  'No tasks currently running': 'Aucune tâche en cours',
  'No entry to show.': 'Aucune entrée à afficher.',
  'needs approval': 'nécessite une approbation',
  'Large workflow': 'Workflow volumineux',
  'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).':
    'Workflow volumineux : {{agents}} agents planifiés (seuil d’alerte {{cap}}).',
  'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).':
    'Workflow volumineux : ~{{tokens}} jetons de sortie prévus (seuil d’alerte {{cap}}).',
  'rejected — edit config to re-approve':
    'rejeté — modifiez la configuration pour réapprouver',
  'Background agent needs approval':
    "L'agent en arrière-plan nécessite une approbation",
  'from nested agent': "de l'agent imbriqué",
  'Requested by {{agent}}': 'Demandé par {{agent}}',
  '"{{agent}}" needs your approval. Send or clear your input to answer.':
    '"{{agent}}" a besoin de votre approbation. Envoyez ou effacez votre saisie pour répondre.',
  'Approve or deny the request above':
    'Approuvez ou refusez la demande ci-dessus',
  Running: 'En cours',
  Pausing: 'Mise en pause',
  Paused: 'En pause',
  'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.':
    "La pause est coopérative ; le travail en cours peut se terminer avant que le workflow ne soit mis en pause. Un appel d'agent en attente d'une approbation d'outil maintient l'exécution dans cet état et continue de compter dans la limite de temps actif tant que l'approbation n'a pas été traitée.",
  'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.':
    "En pause : aucun nouvel agent ne démarrera ; le code du script entre les appels d'agents continue de s'exécuter. Appuyez sur p pour reprendre. /clear, /branch et le changement de session annulent les exécutions en pause.",
  'Pause/resume was rejected; the workflow state changed. Try again.':
    "La mise en pause ou la reprise a été refusée ; l'état du workflow a changé. Réessayez.",
  'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.':
    'Astuce : utilisez `/workflows p <runId>` ou Tâches en arrière-plan + p pour mettre en pause/reprendre de façon coopérative ; utilisez `/workflows <runId>` pour les détails.',
  Completed: 'Terminé',
  Failed: 'Échec',
  Stopped: 'Arrêté',
  Shell: 'Shell',
  Monitor: 'Moniteur',
  Command: 'Commande',
  Dream: 'Dream',
  '[dream] memory consolidation': '[dream] consolidation de la mémoire',
  '[dream] memory consolidation (reviewing {{count}} session)':
    '[dream] consolidation de la mémoire (analyse de {{count}} session)',
  '[dream] memory consolidation (reviewing {{count}} sessions)':
    '[dream] consolidation de la mémoire (analyse de {{count}} sessions)',
  '... and {{count}} more': '... et {{count}} de plus',
  'The TOML format is deprecated. Would you like to migrate them to Markdown format?':
    'Le format TOML est obsolète. Souhaitez-vous les migrer vers le format Markdown ?',
  '(Backups will be created and original files will be preserved)':
    '(Des sauvegardes seront créées et les fichiers originaux seront conservés)',

  // ============================================================================
  // Phrases de chargement
  // ============================================================================
  'Waiting for user confirmation...':
    "En attente de la confirmation de l'utilisateur...",
  // ============================================================================
  // Phrases de chargement amusantes
  // ============================================================================

  // ============================================================================
  // Paramètres d'extension - Saisie
  // ============================================================================
  'Enter value...': 'Entrer une valeur...',
  'Enter sensitive value...': 'Entrer une valeur sensible...',
  'Press Enter to submit, Escape to cancel':
    'Appuyez sur Enter pour soumettre, Escape pour annuler',

  // ============================================================================
  // Outil de migration de commandes
  // ============================================================================
  'Markdown file already exists: {{filename}}':
    'Le fichier Markdown existe déjà : {{filename}}',
  'TOML Command Format Deprecation Notice':
    "Avis d'obsolescence du format de commande TOML",
  'Found {{count}} command file(s) in TOML format:':
    'Trouvé {{count}} fichier(s) de commande au format TOML :',
  'The TOML format for commands is being deprecated in favor of Markdown format.':
    "Le format TOML pour les commandes est en cours d'abandon au profit du format Markdown.",
  'Markdown format is more readable and easier to edit.':
    'Le format Markdown est plus lisible et plus facile à modifier.',
  'You can migrate these files automatically using:':
    'Vous pouvez migrer ces fichiers automatiquement en utilisant :',
  'Or manually convert each file:':
    'Ou convertir chaque fichier manuellement :',
  'TOML: prompt = "..." / description = "..."':
    'TOML : prompt = "..." / description = "..."',
  'Markdown: YAML frontmatter + content':
    'Markdown : YAML frontmatter + contenu',
  'The migration tool will:': "L'outil de migration va :",
  'Convert TOML files to Markdown': 'Convertir les fichiers TOML en Markdown',
  'Create backups of original files':
    'Créer des sauvegardes des fichiers originaux',
  'Preserve all command functionality':
    'Préserver toutes les fonctionnalités des commandes',
  'TOML format will continue to work for now, but migration is recommended.':
    "Le format TOML continuera à fonctionner pour l'instant, mais la migration est recommandée.",

  // ============================================================================
  // Extensions - Commande Explore
  // ============================================================================
  'Open extensions page in your browser':
    'Ouvrir la page des extensions dans votre navigateur',
  'Unknown extensions source: {{source}}.':
    "Source d'extensions inconnue : {{source}}.",
  'Would open extensions page in your browser: {{url}} (skipped in test environment)':
    'Ouvrirait la page des extensions dans votre navigateur : {{url}} (ignoré en environnement de test)',
  'View available extensions at {{url}}':
    'Voir les extensions disponibles sur {{url}}',
  'Opening extensions page in your browser: {{url}}':
    'Ouverture de la page des extensions dans votre navigateur : {{url}}',
  'Failed to open browser. Check out the extensions gallery at {{url}}':
    "Échec de l'ouverture du navigateur. Consultez la galerie d'extensions sur {{url}}",
  'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})':
    'Nouvelle tentative dans {{seconds}} secondes… (tentative {{attempt}}/{{maxRetries}})',
  'Press Ctrl+Y to retry': 'Appuyez sur Ctrl+Y pour réessayer',
  'No failed request to retry.': 'Aucune requête échouée à réessayer.',
  'to retry last request': 'pour réessayer la dernière requête',

  // ============================================================================
  // Authentification du plan de codage
  // ============================================================================
  'API key cannot be empty.': "L'API Key ne peut pas être vide.",
  'You can get your Coding Plan API key here':
    'Vous pouvez obtenir votre Coding Plan API Key ici',
  'Failed to update Coding Plan configuration: {{message}}':
    'Échec de la mise à jour de la configuration Coding Plan : {{message}}',

  // ============================================================================
  // Configuration de clé API personnalisée
  // ============================================================================
  'You can configure your API key and models in settings.json':
    'Vous pouvez configurer votre API Key et vos modèles dans settings.json',
  'Refer to the documentation for setup instructions':
    'Consultez la documentation pour les instructions de configuration',

  // ============================================================================
  // Boîte de dialogue Auth - Titres et étiquettes
  // ============================================================================
  'Coding Plan': 'Coding Plan',
  Custom: 'Personnalisé',
  'Select Region for Coding Plan': 'Sélectionner la région pour Coding Plan',
  'Choose based on where your account is registered':
    "Choisissez en fonction de l'endroit où votre compte est enregistré",
  'Enter Coding Plan API Key': 'Entrer la Coding Plan API Key',

  // ============================================================================
  // Mises à jour internationales Coding Plan
  // ============================================================================
  'New model configurations are available for {{region}}. Update now?':
    'De nouvelles configurations de modèle sont disponibles pour {{region}}. Mettre à jour maintenant ?',
  '{{region}} configuration updated successfully. Model switched to "{{model}}".':
    'Configuration {{region}} mise à jour avec succès. Modèle changé en "{{model}}".',
  // ============================================================================
  // Composant d'utilisation du contexte
  // ============================================================================
  'Context Usage': 'Utilisation du contexte',
  'No API response yet. Send a message to see actual usage.':
    "Pas encore de réponse API. Envoyez un message pour voir l'utilisation réelle.",
  'Estimated usage, including the conversation':
    'Utilisation estimée, conversation comprise',
  'No provider usage yet. These are local estimates, including the conversation.':
    "Pas encore d'utilisation du fournisseur. Ce sont des estimations locales, conversation comprise.",
  'Estimated pre-conversation overhead':
    'Surcharge estimée avant la conversation',
  'Context window': 'Fenêtre de contexte',
  Used: 'Utilisé',
  Free: 'Libre',
  'Autocompact buffer': 'Réserve de compaction',
  'Usage by category': 'Utilisation par catégorie',
  'System prompt': 'Invite système',
  'Built-in tools': 'Outils intégrés',
  'MCP tools': 'MCP tools',
  'Instruction files': 'Fichiers d’instructions',
  'Auto memory': 'Mémoire automatique',
  'Memory files': 'Fichiers mémoire',
  Skills: 'Compétences',
  Messages: 'Messages',
  'Startup context': 'Contexte de démarrage',
  Unattributed: 'Non attribué',
  'Cached prefix': 'Préfixe en cache',
  'Run /context detail for per-item breakdown.':
    'Exécutez /context detail pour une répartition par élément.',
  'body loaded': 'corps chargé',
  memory: 'mémoire',
  '{{region}} configuration updated successfully.':
    'Configuration {{region}} mise à jour avec succès.',
  'Authenticated successfully with {{region}}. API key and model configs saved to settings.json.':
    'Authentification réussie avec {{region}}. API Key et configurations de modèle enregistrées dans settings.json.',
  'Tip: Use /model to switch between available Coding Plan models.':
    'Conseil : Utilisez /model pour basculer entre les modèles Coding Plan disponibles.',
  'Type something...': 'Tapez quelque chose...',
  Submit: 'Soumettre',
  'Submit answers': 'Soumettre les réponses',
  Cancel: 'Annuler',
  'Your answers:': 'Vos réponses :',
  '(not answered)': '(sans réponse)',
  '(Recommended)': '(Recommandé)',
  'Ready to submit your answers?': 'Prêt à soumettre vos réponses ?',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select':
    "↑/↓ : Naviguer | ←/→ : Changer d'onglet | Enter : Sélectionner",
  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel':
    "↑/↓ : Naviguer | ←/→ : Changer d'onglet | Space : Basculer | Enter : Confirmer | Esc : Annuler",
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel':
    "↑/↓ : Naviguer | ←/→ : Changer d'onglet | Enter : Sélectionner | Esc : Annuler",
  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓ : Naviguer | Space : Basculer | Enter : Confirmer | Esc : Annuler',
  '↑/↓: Navigate | Enter: Select | Esc: Cancel':
    '↑/↓ : Naviguer | Enter : Sélectionner | Esc : Annuler',
  'Authenticate using Qwen OAuth': 'Authentifier avec Qwen OAuth',
  'Authenticate using Alibaba Cloud Coding Plan':
    'Authentifier avec Alibaba Cloud Coding Plan',
  'Region for Coding Plan (china/global)':
    'Région pour Coding Plan (china/global)',
  'API key for Coding Plan': 'API Key pour Coding Plan',
  'Show current authentication status':
    "Afficher le statut d'authentification actuel",
  'Authentication completed successfully.':
    'Authentification terminée avec succès.',
  'Starting Qwen OAuth authentication...':
    "Démarrage de l'authentification Qwen OAuth...",
  'Successfully authenticated with Qwen OAuth.':
    'Authentification réussie avec Qwen OAuth.',
  'Failed to authenticate with Qwen OAuth: {{error}}':
    "Échec de l'authentification avec Qwen OAuth : {{error}}",
  'Processing Alibaba Cloud Coding Plan authentication...':
    "Traitement de l'authentification Alibaba Cloud Coding Plan...",
  'Successfully authenticated with Alibaba Cloud Coding Plan.':
    'Authentification réussie avec Alibaba Cloud Coding Plan.',
  'Failed to authenticate with Coding Plan: {{error}}':
    "Échec de l'authentification avec Coding Plan : {{error}}",
  '阿里云百炼 (aliyun.com)': '阿里云百炼 (aliyun.com)',
  Global: 'Global',
  'Alibaba Cloud (alibabacloud.com)': 'Alibaba Cloud (alibabacloud.com)',
  'Select region for Coding Plan:': 'Sélectionner la région pour Coding Plan :',
  'Enter your Coding Plan API key: ': 'Entrez votre Coding Plan API Key : ',
  'Select authentication method:':
    "Sélectionner la méthode d'authentification :",
  '\n=== Authentication Status ===\n': "\n=== Statut d'authentification ===\n",
  '⚠  No authentication method configured.\n':
    "⚠  Aucune méthode d'authentification configurée.\n",
  'Run one of the following commands to get started:\n':
    "Exécutez l'une des commandes suivantes pour commencer :\n",
  '  qwen auth qwen-oauth     - Authenticate with Qwen OAuth (discontinued)':
    '  qwen auth qwen-oauth     - Authentification avec Qwen OAuth (abandonné)',
  'Or simply run:': 'Ou simplement exécutez :',
  '  qwen auth                - Interactive authentication setup\n':
    "  qwen auth                - Configuration d'authentification interactive\n",
  '✓ Authentication Method: Qwen OAuth':
    "✓ Méthode d'authentification : Qwen OAuth",
  '  Type: Free tier (discontinued 2026-04-15)':
    '  Type : Niveau gratuit (abandonné 2026-04-15)',
  '  Limit: No longer available': '  Limite : Plus disponible',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.':
    'Le niveau gratuit Qwen OAuth a été abandonné le 2026-04-15. Exécutez /auth pour passer à Coding Plan, OpenRouter, Fireworks AI ou un autre fournisseur.',
  '✓ Authentication Method: Alibaba Cloud Coding Plan':
    "✓ Méthode d'authentification : Alibaba Cloud Coding Plan",
  '中国 (China) - 阿里云百炼': '中国 (Chine) - 阿里云百炼',
  'Global - Alibaba Cloud': 'Global - Alibaba Cloud',
  '  Region: {{region}}': '  Région : {{region}}',
  '  Current Model: {{model}}': '  Modèle actuel : {{model}}',
  '  Config Version: {{version}}': '  Version de config : {{version}}',
  '  Status: API key configured\n': '  Statut : API Key configurée\n',
  '⚠  Authentication Method: Alibaba Cloud Coding Plan (Incomplete)':
    "⚠  Méthode d'authentification : Alibaba Cloud Coding Plan (Incomplète)",
  '  Issue: API key not found in environment or settings\n':
    "  Problème : API Key introuvable dans l'environnement ou les paramètres\n",
  '  Run `qwen auth coding-plan` to re-configure.\n':
    '  Exécutez `qwen auth coding-plan` pour reconfigurer.\n',
  '✓ Authentication Method: {{type}}':
    "✓ Méthode d'authentification : {{type}}",
  '  Status: Configured\n': '  Statut : Configuré\n',
  'Failed to check authentication status: {{error}}':
    "Échec de la vérification du statut d'authentification : {{error}}",
  'Select an option:': 'Sélectionner une option :',
  'Raw mode not available. Please run in an interactive terminal.':
    'Mode brut non disponible. Veuillez exécuter dans un terminal interactif.',
  '(Use ↑ ↓ arrows to navigate, Enter to select, Ctrl+C to exit)\n':
    '(Utilisez les flèches ↑ ↓ pour naviguer, Enter pour sélectionner, Ctrl+C pour quitter)\n',
  'Switch to plan mode or exit plan mode':
    'Passer en mode plan ou quitter le mode plan',
  'Set the reasoning effort for the current model.':
    'Définir le niveau de raisonnement du modèle actuel.',
  'The current model does not expose reasoning effort tiers.':
    'Le modèle actuel ne permet pas de choisir le niveau de raisonnement.',
  'Exited plan mode. Previous approval mode restored.':
    "Mode plan quitté. Mode d'approbation précédent restauré.",
  'Enabled plan mode. The agent will analyze and plan without executing tools.':
    "Mode plan activé. L'agent analysera et planifiera sans exécuter d'outils.",
  'Already in plan mode. Use "/plan exit" to exit plan mode.':
    'Déjà en mode plan. Utilisez "/plan exit" pour quitter le mode plan.',
  'Not in plan mode. Use "/plan" to enter plan mode first.':
    'Pas en mode plan. Utilisez "/plan" pour entrer en mode plan d\'abord.',
  "Set up Qwen Code's status line UI":
    "Configurer l'interface de la barre de statut de Qwen Code",
  'Press ↑ to edit queued messages':
    'Appuyez sur ↑ pour modifier les messages en file d’attente',
  'Add a QWEN.md file to give Qwen Code persistent project context.':
    'Ajoutez un fichier QWEN.md pour donner à Qwen Code un contexte de projet persistant.',
  'Use /btw to ask a quick side question without disrupting the conversation.':
    'Utilisez /btw pour poser une question secondaire rapide sans perturber la conversation.',
  'Context is almost full! Run /compress now or start /new to continue.':
    'Le contexte est presque plein ! Lancez /compress maintenant ou démarrez /new pour continuer.',
  'Context is getting full. Use /compress to free up space.':
    'Le contexte se remplit. Utilisez /compress pour libérer de l’espace.',
  'Long conversation? /compress summarizes history to free context.':
    'Conversation longue ? /compress résume l’historique pour libérer du contexte.',
  'Manage extension settings': 'Gérer les paramètres de l’extension',
  'Ask a quick side question without affecting the main conversation':
    'Poser rapidement une question annexe sans affecter la conversation principale',
  'Get a second opinion on the current conversation from a reviewer model':
    "Obtenir un deuxième avis sur la conversation actuelle auprès d'un modèle examinateur",
  'Consulting advisor...': "Consultation de l'advisor...",
  'Advisor review failed: {{error}}':
    "Échec de la revue de l'advisor : {{error}}",
  'No conversation context available for /advisor':
    'Aucun contexte de conversation disponible pour /advisor',
  'No conversation context available for /btw':
    'Aucun contexte de conversation disponible pour /btw',
  'Focus too long (max {{max}} chars)':
    'Focus trop long (max {{max}} caractères)',
  'Another operation is in progress, wait for it to complete before running /advisor':
    "Une autre opération est en cours, attendez qu'elle se termine avant d'exécuter /advisor",
  'No response received.': 'Aucune réponse reçue.',
  'No model configured.': 'Aucun modèle configuré.',
  'Manage Arena sessions': 'Gérer les sessions Arena',
  'Start an Arena session with multiple models competing on the same task':
    "Démarrer une session Arena où plusieurs modèles s'affrontent sur la même tâche",
  'Stop the current Arena session': 'Arrêter la session Arena en cours',
  'Show the current Arena session status':
    "Afficher l'état de la session Arena en cours",
  'Select a model result and merge its diff into the current workspace':
    "Sélectionner un résultat de modèle et fusionner son diff dans l'espace de travail actuel",
  'No running Arena session found.': 'Aucune session Arena en cours trouvée.',
  'No Arena session found. Start one with /arena start.':
    'Aucune session Arena trouvée. Lancez-en une avec /arena start.',
  'Arena session is still running. Wait for it to complete or use /arena stop first.':
    "La session Arena est encore en cours. Attendez qu'elle se termine ou utilisez d'abord /arena stop.",
  'No successful agent results to select from. All agents failed or were cancelled.':
    "Aucun résultat d'agent réussi à sélectionner. Tous les agents ont échoué ou ont été annulés.",
  'Use /arena stop to end the session.':
    'Utilisez /arena stop pour terminer la session.',
  'No idle agent found matching "{{name}}".':
    'Aucun agent inactif trouvé correspondant à "{{name}}".',
  'Failed to apply changes from {{label}}: {{error}}':
    "Échec de l'application des modifications de {{label}} : {{error}}",
  'Applied changes from {{label}} to workspace. Arena session complete.':
    "Modifications de {{label}} appliquées à l'espace de travail. Session Arena terminée.",
  'Discard all Arena results and clean up worktrees?':
    'Supprimer tous les résultats Arena et nettoyer les arbres de travail ?',
  'Arena results discarded. All worktrees cleaned up.':
    'Résultats Arena supprimés. Tous les arbres de travail ont été nettoyés.',
  'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.':
    "Arena n'est pas pris en charge en mode non interactif. Utilisez le mode interactif pour démarrer une session Arena.",
  'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.':
    "Arena n'est pas pris en charge en mode non interactif. Utilisez le mode interactif pour arrêter une session Arena.",
  'Arena is not supported in non-interactive mode.':
    "Arena n'est pas pris en charge en mode non interactif.",
  'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.':
    "Une session Arena existe. Utilisez /arena stop ou /arena select pour la terminer avant d'en démarrer une nouvelle.",
  'Usage: /arena start --models model1,model2 <task>':
    'Utilisation : /arena start --models model1,model2 <tâche>',
  'Models to compete (required, at least 2)':
    'Modèles en compétition (obligatoire, au moins 2)',
  'Format: authType:modelId or just modelId':
    'Format : authType:modelId ou simplement modelId',
  'Arena requires at least 2 models. Use --models model1,model2 to specify.':
    'Arena nécessite au moins 2 modèles. Utilisez --models model1,model2 pour les spécifier.',
  'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}':
    'Arena démarrée avec {{count}} agents sur la tâche : "{{task}}"\nModèles :\n{{modelList}}',
  'Arena panes are running in tmux. Attach with: `{{command}}`':
    "Les panneaux Arena sont en cours d'exécution dans tmux. Attachez avec : `{{command}}`",
  '[{{label}}] failed: {{error}}': '[{{label}}] a échoué : {{error}}',
  'Loading suggestions...': 'Chargement des suggestions...',
  'Open the memory manager.': 'Ouvrir le gestionnaire de mémoire.',
  'Save a durable memory to the memory system.':
    'Enregistrer une mémoire durable dans le système de mémoire.',
  'Show context window usage breakdown. Use "/context detail" for per-item breakdown.':
    'Afficher le détail de l’utilisation de la fenêtre de contexte. Utilisez "/context detail" pour le détail par élément.',
  'Show per-item context usage breakdown.':
    'Afficher le détail de l’utilisation du contexte par élément.',

  // === Missing key backfill ===
  'to expand details': 'pour développer les détails',
  'The name of the extension to update.':
    "Le nom de l'extension à mettre à jour.",
  'Session (temporary)': 'Session (temporaire)',
  'Open auto-memory folder': 'Ouvrir le dossier de mémoire automatique',
  'Auto-memory: {{status}}': 'Mémoire automatique : {{status}}',
  'Auto-dream: {{status}} · {{lastDream}} · /dream to run':
    'Rêve automatique : {{status}} · {{lastDream}} · /dream pour lancer',
  'Auto-skill: {{status}}': 'Compétence automatique : {{status}}',
  never: 'jamais',
  on: 'activé',
  off: 'désactivé',
  'Remove matching entries from managed auto-memory.':
    'Supprimer les entrées correspondantes de la mémoire automatique gérée.',
  'Usage: /forget <memory text to remove>':
    'Utilisation : /forget <texte de mémoire à supprimer>',
  'No managed auto-memory entries matched: {{query}}':
    'Aucune entrée de mémoire automatique gérée ne correspond à : {{query}}',
  'Bind a GitHub pull request to this session':
    'Lier une pull request GitHub à cette session',
  'Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Utilisation : /pr [numéro | url | ~numéro | unbind <numéro | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'No PRs bound to this session.': 'Aucune PR liée à cette session.',
  'Bound PRs: {{list}}': 'PR liées : {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    'Référence de PR invalide. Utilisation : /pr [numéro | url | ~numéro | unbind <numéro | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.':
    'Impossible de résoudre la PR #{{number}} via gh. Indiquez l’URL complète de la PR.',
  'Bound PR #{{number}} to this session: {{url}}':
    'PR #{{number}} liée à cette session : {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}':
    'La PR #{{number}} est déjà liée à cette session : {{url}}',
  'Failed to bind PR #{{number}}.': 'Échec de la liaison de la PR #{{number}}.',
  'Failed to bind PR #{{number}}: {{message}}':
    'Échec de la liaison de la PR #{{number}} : {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}':
    'PR #{{number}} dissociée de cette session : {{url}}',
  'PR #{{number}} is not bound to this session.':
    'La PR #{{number}} n’est pas liée à cette session.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}':
    'La PR #{{number}} est liée à une autre URL dans cette session : {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}':
    'Échec de la dissociation de la PR #{{number}} : {{message}}',
  'Could not read the PR bindings for this session.':
    'Impossible de lire les liaisons PR de cette session.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.':
    'GitHub CLI (gh) est indisponible ou a expiré. Indiquez l’URL complète de la PR pour lier sans lui.',
  'Consolidate managed auto-memory topic files.':
    'Consolider les fichiers de sujets de mémoire automatique gérée.',
  'Press c to copy the authorization URL to your clipboard.':
    "Appuyez sur c pour copier l'URL d'autorisation dans le presse-papiers.",
  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.':
    "Demande de copie envoyée au terminal. Si le collage est vide, copiez manuellement l'URL ci-dessus.",
  'Cannot write to terminal — copy the URL above manually.':
    "Impossible d'écrire dans le terminal — copiez manuellement l'URL ci-dessus.",
  'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.':
    'API Key invalide. Les Coding Plan API Keys commencent par "sk-sp-". Veuillez vérifier.',
  'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.':
    'API Key invalide. Les clés à la demande commencent par "sk-" ou "sk-ws-". Les clés Token Plan ("sk-sp-") nécessitent l\'entrée Token Plan.',
  'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.':
    'API Key invalide. Les Token Plan API Keys commencent par "sk-sp-". Générez-en une depuis la console Token Plan, ou utilisez l\'entrée Standard API Key pour une clé à la demande.',
  'Lock release warning': 'Avertissement de libération du verrou',
  'Metadata write warning': "Avertissement d'écriture des métadonnées",
  "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.":
    "Les dreams suivants peuvent être ignorés comme verrouillés jusqu'à ce que le prochain nettoyage des sessions obsolètes supprime le fichier.",
  "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.":
    "La porte du planificateur n'a pas vu l'horodatage de ce dream ; le prochain cycle de dream peut se relancer plus tôt que d'habitude.",
  '% used': '% utilisé',
  '% context used': '% de contexte utilisé',
  'Clipboard text exceeds the {{limit}} MiB limit. Try pasting less text.':
    'Le texte du presse-papiers dépasse la limite de {{limit}} MiB. Essayez de coller moins de texte.',
  'Context exceeds limit! Use /compress or /clear to reduce.':
    'Le contexte dépasse la limite ! Utilisez /compress ou /clear pour le réduire.',
  // === History collapse/expand commands ===
  'Set history to collapse by default when resuming a session':
    'Set history to collapse by default when resuming a session',
  'Set history to expand by default when resuming a session':
    'Set history to expand by default when resuming a session',
  'Expand the currently collapsed history transcript':
    'Expand the currently collapsed history transcript',
  'Control history display preferences and visibility':
    'Control history display preferences and visibility',
  'History will be collapsed by default for future resumed sessions.':
    'History will be collapsed by default for future resumed sessions.',
  'History will be expanded by default for future resumed sessions.':
    'History will be expanded by default for future resumed sessions.',
  'History is already expanded in this session.':
    'History is already expanded in this session.',
  'Usage: /history collapse-on-resume|expand-on-resume|expand-now':
    'Usage: /history collapse-on-resume|expand-on-resume|expand-now',
  'History collapsed: {{n}} messages hidden. Use /history expand-now to show.':
    'Historique réduit : {{n}} messages masqués. Utilisez /history expand-now pour afficher.',

  // === Same-as-English optimization ===
  Auth: 'Authentification',
  Auto: 'Automatique',
  Tokens: 'Jetons',
  tokens: 'jetons',
  '中国 (China)': 'Chine',

  // Stats Dashboard — Category 2
  'Activity Heatmap': "Carte d'activité",
  Less: 'Moins',
  More: 'Plus',
  Sessions: 'Sessions',
  Duration: 'Durée',
  Projects: 'Projets',
  'Loading stats...': 'Chargement des stats...',
  '(no data)': '(aucune donnée)',
  d: 'j',
  h: 'h',
  m: 'm',
  Input: 'Entrée',
  Models: 'Modèles',
  'All time': 'Tout le temps',
  'Last 7 days': '7 derniers jours',
  'Last 30 days': '30 derniers jours',
  'Show usage statistics dashboard.':
    "Afficher le tableau de bord des statistiques d'utilisation.",

  // Stats Dashboard — keyboard hints (not translated)
  'tab \xB7 esc': 'tab \xB7 esc',
  'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc':
    'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc',
  'tab \xB7 r dates \xB7 esc': 'tab \xB7 r dates \xB7 esc',

  // Stats Dashboard — missing labels
  'API Requests': 'Requêtes API',
  'Tool Calls': "Appels d'outils",
  'Success rate': 'Taux de réussite',
  'Code Changes': 'Modifications du code',
  Tool: 'Outil',
  reqs: 'req.',
  in: 'ent.',
  out: 'sort.',
  'In/Out': 'Ent/Sort',
  // Update command
  'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.':
    'La mise à jour vers une version précise nécessite une installation autonome. Installez manuellement la version {{version}} avec votre méthode d’installation.',
  'Check for Qwen Code updates and install if available':
    'Vérifier les mises à jour de Qwen Code et installer si disponible',
  'Qwen Code update available! {{current}} → {{latest}}':
    'Mise à jour de Qwen Code disponible ! {{current}} → {{latest}}',
  'A new version of Qwen Code is available! {{current}} → {{latest}}':
    'Une nouvelle version de Qwen Code est disponible ! {{current}} → {{latest}}',
  'Qwen Code {{version}} is up to date!': 'Qwen Code {{version}} est à jour !',
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.':
    'Échec de la vérification des mises à jour ({{reason}}). Vérifiez votre réseau ou la configuration du registre.',
  'Update check skipped ({{reason}}) — run /update to retry.':
    'Vérification des mises à jour ignorée ({{reason}}) — exécutez /update pour réessayer.',
  'registry did not respond within {{seconds}}s':
    "le registre n'a pas répondu en {{seconds}}s",
  'registry unreachable': 'registre inaccessible',
  'registry error': 'erreur du registre',
  'Unable to check for updates: {{reason}}':
    'Impossible de vérifier les mises à jour : {{reason}}',
  'Update successful! The new version will be used on your next run.':
    'Mise à jour réussie ! La nouvelle version sera utilisée lors de la prochaine exécution.',
  'An update is already in progress. Restart Qwen Code when it finishes.':
    'Une mise à jour est déjà en cours. Redémarrez Qwen Code une fois la mise à jour terminée.',
  'Update downloaded. It will be applied after you exit this session.':
    'Mise à jour téléchargée. Elle sera appliquée après avoir quitté cette session.',
  'Update failed: {{error}}': 'Échec de la mise à jour : {{error}}',
  'Downloading update...': 'Téléchargement de la mise à jour...',
  'Update successful! Please restart Qwen Code to use the new version. Switching model providers before restarting may not work correctly.':
    'Mise à jour réussie ! Redémarrez Qwen Code pour utiliser la nouvelle version. Changer de fournisseur de modèle avant le redémarrage peut ne pas fonctionner correctement.',
  'Automatic update failed. Please try updating manually.':
    'La mise à jour automatique a échoué. Essayez de mettre à jour manuellement.',
  'Automatic update failed: {{error}}. Re-run the installer to update manually.':
    'Échec de la mise à jour automatique : {{error}}. Relancez le programme d’installation pour mettre à jour manuellement.',
  'Running from a local git clone. Please update with "git pull".':
    'Exécution depuis un clone Git local. Veuillez mettre à jour avec "git pull".',
  'Running via npx, update not applicable.':
    'Exécution via npx, mise à jour non applicable.',
  'Running via pnpx, update not applicable.':
    'Exécution via pnpx, mise à jour non applicable.',
  'Running via bunx, update not applicable.':
    'Exécution via bunx, mise à jour non applicable.',
  'Installed via Homebrew. Please update with "brew upgrade".':
    'Installé via Homebrew. Veuillez mettre à jour avec "brew upgrade".',
  "Locally installed. Please update via your project's package.json.":
    'Installé localement. Veuillez mettre à jour via le package.json de votre projet.',
  'Update requires sudo. Please run:':
    'La mise à jour nécessite sudo. Veuillez exécuter :',
  'Standalone install detected. Attempting to automatically update now...':
    'Installation autonome détectée. Tentative de mise à jour automatique...',
  'Standalone install detected. Please rerun the standalone installer to update:':
    'Installation autonome détectée. Veuillez relancer l’installateur autonome pour mettre à jour :',
  'Run the following to update:':
    'Exécutez la commande suivante pour mettre à jour :',
  'Unable to auto-update this standalone installation. Please reinstall from:':
    'Impossible de mettre à jour automatiquement cette installation autonome. Veuillez réinstaller depuis :',
  'Manual update required. Please reinstall Qwen Code.':
    'Mise à jour manuelle requise. Veuillez réinstaller Qwen Code.',
  'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.':
    'Cette session utilise l’image de bac à sable personnalisée {{image}}. Mettez à jour l’image et redémarrez Qwen Code.',
  'Update Qwen Code on the host, then restart the sandbox.':
    'Mettez à jour Qwen Code sur l’hôte, puis redémarrez le bac à sable.',
  'The update will be installed after you exit this session.':
    'La mise à jour sera installée après la fermeture de cette session.',
  'Run /update to install the update on the host.':
    'Exécutez /update pour installer la mise à jour sur l’hôte.',
  'Run /update to install the update.':
    'Exécutez /update pour installer la mise à jour.',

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
    "L'enregistrement de la session s'est arrêté après un échec d'écriture. Les nouveaux messages de la session concernée ne seront pas enregistrés. Vérifiez l'espace disque et les autorisations, puis démarrez une nouvelle session pour reprendre l'enregistrement. Consultez le journal de débogage pour plus de détails.",
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.':
    "L'enregistrement de la session s'est arrêté après un échec d'écriture. Les nouveaux messages de la session concernée ne seront pas enregistrés. Vérifiez l'espace disque et les autorisations, puis exécutez `/clear` pour démarrer une nouvelle session enregistrée. Consultez le journal de débogage pour plus de détails.",

  // ==========================================================================
  // Auto-skill curator (/curator command)
  // ==========================================================================
  'Maintain project auto-skills based on recent use.':
    'Gérer les compétences automatiques du projet selon leur utilisation récente.',
  'Show project auto-skill lifecycle status.':
    'Afficher l’état du cycle de vie des compétences automatiques du projet.',
  'Run project auto-skill lifecycle maintenance.':
    'Exécuter la maintenance du cycle de vie des compétences automatiques du projet.',
  'Restore an archived project auto-skill.':
    'Restaurer une compétence automatique du projet archivée.',
  'Auto-skill curator': 'Gestionnaire de compétences automatiques',
  'Last run: {{time}}': 'Dernière exécution : {{time}}',
  'Active: {{count}}': 'Actives : {{count}}',
  'Stale: {{count}}': 'Obsolètes : {{count}}',
  'Archived: {{count}}': 'Archivées : {{count}}',
  'Stale skills:': 'Compétences obsolètes :',
  'Pinned skills:': 'Compétences épinglées :',
  'Archived skills:': 'Compétences archivées :',
  'Dry run complete.': 'Simulation terminée.',
  'Curator run complete.': 'Exécution du gestionnaire terminée.',
  'Checked: {{count}}': 'Vérifiées : {{count}}',
  'First observed: {{count}}': 'Observées pour la première fois : {{count}}',
  'Marked stale: {{count}}': 'Marquées comme obsolètes : {{count}}',
  'Reactivated: {{count}}': 'Réactivées : {{count}}',
  'Skipped archive collisions: {{count}}':
    "Collisions d'archivage ignorées : {{count}}",
  'Archive candidates:': "Candidates à l'archivage :",
  'Skipped archive collisions:': "Collisions d'archivage ignorées :",
  'Skipped rename errors: {{count}}':
    'Erreurs de renommage ignorées : {{count}}',
  'Skipped rename errors:': 'Erreurs de renommage ignorées :',
  '{{verb}}: {{count}}': '{{verb}} : {{count}}',
  'Would archive': 'Seraient archivées',
  Archived: 'Archivées',
  'Failed to read auto-skill curator status: {{message}}':
    "Impossible de lire l'état du gestionnaire de compétences automatiques : {{message}}",
  'Usage: /curator run [--dry-run]': 'Utilisation : /curator run [--dry-run]',
  'Failed to run auto-skill curator: {{message}}':
    "Impossible d'exécuter le gestionnaire de compétences automatiques : {{message}}",
  'Usage: /curator restore <directory>':
    'Utilisation : /curator restore <répertoire>',
  'Restored auto-skill: {{name}}':
    'Compétence automatique restaurée : {{name}}',
  'Failed to restore auto-skill: {{message}}':
    'Échec de la restauration de la compétence automatique : {{message}}',
  'Exclude an auto-skill from automatic maintenance.':
    'Exclure une compétence automatique de la maintenance automatique.',
  'Return a pinned auto-skill to automatic maintenance.':
    'Réintégrer une compétence automatique épinglée à la maintenance automatique.',
  'Usage: /curator pin <directory>': 'Utilisation : /curator pin <répertoire>',
  'Usage: /curator unpin <directory>':
    'Utilisation : /curator unpin <répertoire>',
  'Pinned auto-skill: {{name}}': 'Compétence automatique épinglée : {{name}}',
  'Unpinned auto-skill: {{name}}':
    'Compétence automatique désépinglée : {{name}}',
  'Failed to update auto-skill pin: {{message}}':
    "Impossible de modifier l'épinglage de la compétence automatique : {{message}}",
  'Auto-skill curator changes are disabled in safe mode.':
    'Les modifications du gestionnaire de compétences automatiques sont désactivées en mode sécurisé.',
  'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.':
    'Les modifications du gestionnaire de compétences automatiques ne sont disponibles que dans les espaces de travail approuvés. Marquez ce dossier comme approuvé avec `/trust`, puis réessayez.',
  'Kept model as {{model}}': 'Modèle conservé : {{model}}',

  // ============================================================================
  // Goal budget stop-reason
  // ============================================================================
  'goal.reason.token_budget':
    "L'objectif a épuisé son budget autonome de jetons ({{count}} {{unit}}). Reprenez l'objectif pour autoriser une autre fenêtre de budget, ou supprimez-le.",
  'goal.reason.turn_budget':
    "L'objectif a épuisé son budget de tours ({{count}} {{unit}}). Reprenez l'objectif pour autoriser une autre fenêtre de tours, ou supprimez-le.",
  'goal.reason.time_budget':
    "L'objectif a épuisé son budget de temps actif ({{count}} {{unit}}). Reprenez l'objectif pour autoriser une autre fenêtre de temps, ou supprimez-le.",
  'goal.reason.unit.token.one': 'jeton',
  'goal.reason.unit.token.few': 'jetons',
  'goal.reason.unit.token.many': 'jetons',
  'goal.reason.unit.turn.one': 'tour',
  'goal.reason.unit.turn.few': 'tours',
  'goal.reason.unit.turn.many': 'tours',
  'goal.reason.unit.minute.one': 'min',
  'goal.reason.unit.minute.few': 'min',
  'goal.reason.unit.minute.many': 'min',
  'goal.reason.unit.second.one': 'seconde',
  'goal.reason.unit.second.few': 'secondes',
  'goal.reason.unit.second.many': 'secondes',
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]':
    'Utilisation : /hooks [list | doctor | disable <cible|--broken|--all> | enable <cible|--all> | remove <cible> [--scope <portée>]]',
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.':
    'Aucun système de hooks actif à recharger. Les modifications des paramètres de hooks prennent effet après le redémarrage de cette session.',
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.':
    "L'interrupteur de tous les hooks est enregistré, mais sa valeur est lue à l'initialisation d'une session ; redémarrez cette session pour l'appliquer.",
  'Settings could not be read; the previous hooks are still active.':
    "Les paramètres n'ont pas pu être lus ; les hooks précédents restent actifs.",
  'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.':
    "Les paramètres système n'ont pas pu être lus ({{paths}}) ; leurs hooks restent inchangés et les autres modifications de hooks ont été appliquées.",
  'Settings written to {{scope}} could not be reloaded.':
    "Les paramètres écrits dans {{scope}} n'ont pas pu être rechargés.",
  'Workspace settings are not active here; use --scope user.':
    "Les paramètres d'espace de travail ne sont pas actifs ici ; utilisez --scope user.",
  'No {{event}} hooks are configured in {{scope}} settings.':
    "Aucun hook {{event}} n'est configuré dans les paramètres {{scope}}.",
  'The {{event}} definition no longer exists.':
    "La définition {{event}} n'existe plus.",
  'Already disabled in user settings: {{key}}.':
    'Déjà désactivé dans les paramètres utilisateur : {{key}}.',
  'All {{count}} broken hook(s) are already disabled in user settings.':
    'Les {{count}} hooks défectueux sont déjà désactivés dans les paramètres utilisateur.',
  'No matching entry for {{key}} was found in hooks.disabled.':
    'Aucune entrée correspondante pour {{key}} trouvée dans hooks.disabled.',
  'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.':
    "L'entrée de nom {{name}} dans hooks.disabled a été conservée : un autre hook l'utilise encore.",
  'The same hook is still defined in system settings and keeps running; that file is administrator-owned.':
    "Le même hook reste défini dans les paramètres système et continue de s'exécuter ; ce fichier appartient à l'administrateur.",
  'Remove: /hooks remove {{target}}': 'Supprimer : /hooks remove {{target}}',
  'Per-hook switches persist settings; they do not guarantee an immediate live-session change.':
    'Les interrupteurs par hook enregistrent les paramètres ; ils ne garantissent pas un changement immédiat dans la session active.',
  'A target is required.': 'Une cible est requise.',
  'System hooks live in an administrator-owned settings file and cannot be removed here.':
    "Les hooks système résident dans un fichier de paramètres appartenant à l'administrateur et ne peuvent pas être supprimés ici.",
  'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.':
    'La clé complète correspond à plusieurs définitions de hook dans cette portée. Supprimez par un nom de hook unique ou modifiez settings.json.',
  'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.':
    'La clé complète correspond à des définitions de hook différentes selon les portées. Spécifiez --scope user ou --scope workspace, ou supprimez par un nom de hook unique.',
  'Removed {{key}} from {{scope}} settings.':
    '{{key}} supprimé des paramètres {{scope}}.',
  '"{{target}}" matches more than one hook: {{candidates}}':
    '"{{target}}" correspond à plusieurs hooks : {{candidates}}',
  'No hook matches "{{target}}".': 'Aucun hook ne correspond à "{{target}}".',
  'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).':
    'État des hooks : {{total}} configurés, {{broken}} cassés, {{warning}} avertissements.',
  'No hook problems found.': 'Aucun problème de hook détecté.',
  'Disable: /hooks disable {{key}}': 'Désactiver : /hooks disable {{key}}',
  'Disable every broken hook: /hooks disable --broken':
    'Désactiver tous les hooks cassés : /hooks disable --broken',
  'No broken hooks found.': 'Aucun hook cassé détecté.',
  'Disabled {{count}} broken hook(s) in user settings.':
    '{{count}} hooks cassés désactivés dans les paramètres utilisateur.',
  'A target is required, or use --broken or --all.':
    'Une cible est requise, ou utilisez --broken ou --all.',
  'Added {{key}} to hooks.disabled in user settings.':
    '{{key}} ajouté à hooks.disabled dans les paramètres utilisateur.',
  'disableAllHooks set to false in user settings.':
    'disableAllHooks défini sur false dans les paramètres utilisateur.',
  'Another scope overrides disableAllHooks with false.':
    'Une autre portée remplace disableAllHooks par false.',
  'disableAllHooks set to true in user settings.':
    'disableAllHooks défini sur true dans les paramètres utilisateur.',
  'Another scope still sets disableAllHooks: true.':
    'Une autre portée définit toujours disableAllHooks: true.',
  'A target is required, or use --all.':
    'Une cible est requise, ou utilisez --all.',
  'Still disabled by hooks.disabled in: {{scopes}}.':
    'Toujours désactivé par hooks.disabled dans : {{scopes}}.',
  'Failed to update hooks: {{error}}':
    'Échec de la mise à jour des hooks : {{error}}',
  'Hook definitions reloaded.': 'Définitions des hooks rechargées.',
  'Hooks were saved, but reloading failed: {{error}}':
    'Les hooks ont été enregistrés, mais le rechargement a échoué : {{error}}',
  'Session hooks cannot be toggled: they are registered for this session only.':
    'Les hooks de session ne peuvent pas être basculés : ils sont enregistrés uniquement pour cette session.',
  'Hook enabled in {{scopes}} settings.':
    'Hook activé dans les paramètres {{scopes}}.',
  'Hook disabled in {{scopes}} settings.':
    'Hook désactivé dans les paramètres {{scopes}}.',
  'Changed hooks.disabled in {{scopes}} settings.':
    'hooks.disabled a été modifié dans les paramètres {{scopes}}.',
  'All hooks are disabled by disableAllHooks.':
    'Tous les hooks sont désactivés par disableAllHooks.',
  'Workspace is untrusted: its hooks are listed but do not run.':
    "L'espace de travail n'est pas approuvé : ses hooks sont listés mais ne s'exécutent pas.",
  'All hooks are still disabled by disableAllHooks: true.':
    'Tous les hooks restent désactivés par disableAllHooks: true.',
  'Failed to toggle hook: {{error}}':
    'Échec du basculement du hook : {{error}}',
  'disabled (hooks.disabled)': 'désactivé (hooks.disabled)',
  'disabled (enabled: false)': 'désactivé (enabled: false)',
  'Project hook settings are not available in this session.':
    'Les paramètres de hooks du projet ne sont pas disponibles dans cette session.',
  'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Ce hook est désactivé par "enabled": false dans la définition de l\'extension ; modifiez le fichier de hooks de l\'extension pour le réactiver.',
  'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Ce hook est désactivé par "enabled": false dans sa définition ; modifiez settings.json pour le réactiver.',
  'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    'Toujours désactivé par "enabled": false dans la définition de l\'extension ; modifiez le fichier de hooks de l\'extension pour le réactiver.',
  'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    'Toujours désactivé par "enabled": false dans sa définition ; modifiez settings.json pour le réactiver.',
  'Space or d to toggle · Enter to select · Esc to go back':
    'Espace ou d pour basculer · Entrée pour sélectionner · Échap pour revenir',
  'Health:': 'État :',
  'Press Space or d to toggle this hook.':
    'Appuyez sur Espace ou d pour basculer ce hook.',
  'Space or d to toggle · Esc to go back':
    'Espace ou d pour basculer · Échap pour revenir',
  'To add or modify hooks, edit settings.json directly or ask Qwen Code.':
    'Pour ajouter ou modifier des hooks, éditez settings.json directement ou demandez à Qwen Code.',
  'PR dependency set: {{delivery}} → {{upstream}}':
    'Dépendance PR définie : {{delivery}} → {{upstream}}',
  'PR dependency cleared: {{delivery}}': 'Dépendance PR effacée : {{delivery}}',
  'PR dependencies are supported only for GitHub HTTPS pull request URLs.':
    'Les dépendances PR ne sont prises en charge que pour les URL de pull request GitHub HTTPS.',
  'A PR cannot depend on itself.': 'Une PR ne peut pas dépendre d’elle-même.',
  'Cannot set a dependency on a review or verify PR.':
    'Impossible de définir une dépendance sur une PR de revue ou de vérification.',
  'Multiple bindings match PR #{{number}}; cannot choose a dependency target.':
    'Plusieurs liaisons correspondent à la PR #{{number}} ; impossible de choisir une dépendance.',
  'Failed to update PR dependency: {{message}}':
    'Échec de la mise à jour de la dépendance PR : {{message}}',
  'PR dependency conflict. Refresh with /pr before retrying.':
    'Conflit de dépendance de PR. Actualisez avec /pr avant de réessayer.',
  'Failed to update PR dependency.':
    'Échec de la mise à jour de la dépendance PR.',
};
