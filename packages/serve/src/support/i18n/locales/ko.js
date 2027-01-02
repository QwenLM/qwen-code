/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Korean translations for Qwen Code CLI

export default {
  'Reads outside the workspace require manual approval in AUTO mode.':
    '자동 모드에서 작업 공간 외부의 파일을 읽으려면 수동 승인이 필요합니다.',
  'Writes outside the workspace require manual approval in AUTO mode.':
    '자동 모드에서 작업 공간 외부에 파일을 쓰려면 수동 승인이 필요합니다.',
  'Commands outside the workspace require manual approval in AUTO mode.':
    '자동 모드에서 작업 공간 외부에서 명령을 실행하려면 수동 승인이 필요합니다.',
  'Rewriting a commit requires manual approval in AUTO mode.':
    '자동 모드에서 커밋을 수정하려면 수동 승인이 필요합니다.',
  'Auto mode previously blocked this exact action. Review it manually.':
    '자동 모드에서 이전에 동일한 작업을 차단했습니다. 직접 검토하세요.',
  'Auto mode reached its consecutive denial limit on this action{{detail}}. Review it manually.':
    '자동 모드에서 이 작업의 연속 거부 횟수가 한도에 도달했습니다{{detail}}. 직접 검토하세요.',
  'Auto mode reached its session denial limit{{detail}}. Review it manually.':
    '자동 모드에서 세션 거부 횟수가 한도에 도달했습니다{{detail}}. 직접 검토하세요.',
  'Auto mode could not classify consecutive actions. Review this action manually.':
    '자동 모드에서 여러 작업을 연속으로 분류하지 못했습니다. 이 작업을 직접 검토하세요.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually. Switching to Default Mode is recommended if you want to continue without the classifier.":
    '자동 모드에서 이 작업을 분류하지 못했습니다{{detail}}. 직접 검토하세요. 분류기 없이 계속하려면 기본 모드로 전환하는 것이 좋습니다.',
  "Auto Mode couldn't classify this action{{detail}}. Review it manually.":
    '자동 모드에서 이 작업을 분류하지 못했습니다{{detail}}. 직접 검토하세요.',
  'Media upload failed. No video generation request was sent.':
    '미디어 업로드에 실패했습니다. 동영상 생성 요청을 보내지 않았습니다.',
  'Video submission timed out.': '동영상 제출 시간이 초과되었습니다.',
  'Invalid JSON response. Check the Base URL and video protocol.':
    'JSON 응답이 잘못되었습니다. 기본 URL과 동영상 프로토콜을 확인하세요.',
  'Video service quota or balance exhausted. Check your credits and billing.':
    '동영상 서비스의 할당량 또는 잔액이 부족합니다. 크레딧과 청구 내역을 확인하세요.',
  'Reopen this session to resume tracking.':
    '세션을 다시 열어 추적을 계속하세요.',
  'Reopen this session to resume downloading.':
    '세션을 다시 열어 다운로드를 계속하세요.',
  'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.':
    '동영상 상태 응답이 올바르지 않습니다. 기본 URL과 동영상 프로토콜을 확인한 후 세션을 다시 여세요.',
  'Video task {{taskId}} completed.': '동영상 작업 {{taskId}} 완료.',
  'Video task {{taskId}} partially completed.':
    '동영상 작업 {{taskId}} 일부 완료.',
  'Video task {{taskId}} failed.': '동영상 작업 {{taskId}} 실패.',
  'Browse files with /artifacts.': '/artifacts 명령으로 파일을 확인하세요.',
  'Video file': '동영상 파일',
  'Last frame': '마지막 프레임',
  'No failed video download to retry.':
    '다시 시도할 실패한 동영상 다운로드가 없습니다.',
  'Video download retry started.': '동영상 다운로드를 다시 시작했습니다.',
  'Could not retry the video download.':
    '동영상 다운로드를 다시 시도할 수 없습니다.',
  'No background tasks.': '백그라운드 작업이 없습니다.',
  'Background tasks ({{count}} total)': '백그라운드 작업(총 {{count}}개)',
  'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.':
    '팁: 빈 입력란에서 ↓ 키로 하단의 백그라운드 작업을 선택하고 Enter 키로 세부 정보와 실시간 진행 상황을 확인하세요.',
  videos: '동영상',
  'text to video': '텍스트로 동영상 생성',
  'frames to video': '프레임으로 동영상 생성',
  'reference to video': '참조 자료로 동영상 생성',
  'video editing': '동영상 편집',
  'video extension': '동영상 연장',
  submitting: '제출 중',
  submission_unknown: '제출 결과 불명',
  queued: '대기열에 있음',
  running: '실행 중',
  downloading: '다운로드 중',
  download_failed: '다운로드 실패',
  publishing: '게시 중',
  partial: '일부 완료',
  completed: '완료',
  failed: '실패',
  unavailable: '사용 불가',
  paused: '일시 중지됨',
  pending: '대기 중',
  saved: '저장됨',
  registered: '등록됨',
  '1 task done': '작업 1개 완료',
  '{{count}} tasks done': '작업 {{count}}개 완료',
  'Video generation failed or was canceled.':
    '동영상 생성이 실패했거나 취소되었습니다.',
  'Remote video task is no longer available.':
    '원격 동영상 작업을 더 이상 사용할 수 없습니다.',
  'Video saved. Last frame unavailable.':
    '동영상을 저장했습니다. 마지막 프레임은 사용할 수 없습니다.',
  'Last frame saved. Video unavailable.':
    '마지막 프레임을 저장했습니다. 동영상은 사용할 수 없습니다.',
  'Some generated files could not be downloaded.':
    '일부 생성 파일을 다운로드하지 못했습니다.',
  'Video task tracking paused. Reopen this session to retry.':
    '동영상 작업 추적을 일시 중지했습니다. 세션을 다시 열어 재시도하세요.',
  'Restore the original video route and credentials to resume.':
    '계속하려면 기존 동영상 서비스 설정과 인증 정보를 복원하세요.',
  'Restore video service authorization to resume.':
    '계속하려면 동영상 서비스 인증을 복원하세요.',
  'Status temporarily unavailable. Retrying.':
    '일시적으로 상태를 확인할 수 없어 다시 시도합니다.',
  'File saved. Reopen this session to retry artifact registration.':
    '파일을 저장했습니다. 세션을 다시 열어 결과물 등록을 재시도하세요.',
  'Saved output is missing or has changed.':
    '저장된 파일이 없거나 변경되었습니다.',
  'File saved. Retrying artifact registration.':
    '파일을 저장했습니다. 결과물 등록을 다시 시도합니다.',
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.':
    '제출이 확인되지 않았습니다. 공급자의 작업 ID를 받지 못해 백그라운드 추적이 비활성화되었습니다. 공급자에게 확인하기 전에는 다시 제출하지 마세요.',
  Artifacts: '결과물',
  'Browse files produced across workspace sessions':
    '작업 공간의 여러 세션에서 생성된 파일 찾아보기',
  'Current session': '현재 세션',
  'Previous sessions': '이전 세션',
  '↑↓ Select · Enter Open · Space Preview · Esc Close':
    '↑↓ 선택 · Enter 열기 · Space 미리 보기 · Esc 닫기',
  '↑↓ Select · Enter Open · Esc Back': '↑↓ 선택 · Enter 열기 · Esc 뒤로',
  'Esc Back': 'Esc 뒤로',
  'Loading artifacts…': '결과물 로드 중…',
  'No matching artifacts': '일치하는 결과물이 없습니다',
  'No artifacts in this workspace': '이 작업 공간에 결과물이 없습니다',
  'Some sessions could not be read.': '일부 세션을 읽지 못했습니다.',
  'Artifacts are unavailable in this workspace.':
    '이 작업 공간에서는 결과물을 사용할 수 없습니다.',
  'File changed or unavailable. Check the original path and file type.':
    '파일이 변경되었거나 사용할 수 없습니다. 원래 경로와 파일 형식을 확인하세요.',
  'Opening files requires a local desktop.':
    '파일을 열려면 로컬 데스크톱이 필요합니다.',
  'Could not open this file. Check the path and default application.':
    '파일을 열 수 없습니다. 경로와 기본 앱을 확인하세요.',
  'PNG preview unavailable. Press Esc, then Enter to open locally.':
    'PNG를 미리 볼 수 없습니다. Esc를 누른 다음 Enter를 눌러 로컬에서 여세요.',
  user: '사용자',
  assistant: '어시스턴트',
  thinking: '생각',
  task: '작업',
  compaction: '압축',
  info: '정보',
  warning: '경고',
  retry: '재시도',
  'stop-hook': '중지 훅',
  'away-recap': '자리 비움 요약',
  'user-shell': '사용자 명령',
  advisor: '어드바이저',
  'arena-agent': '아레나 에이전트',
  'arena-session': '아레나 세션',
  goal: '목표',
  'Protected input': '보호된 입력',
  'Focused input. Cursor: {{position}}': '입력에 포커스됨. 커서: {{position}}',
  'Unfocused input.': '입력에 포커스 없음.',
  'Focused Prompt: {{value}}': '포커스된 프롬프트: {{value}}',
  'Prompt: {{value}}': '프롬프트: {{value}}',
  'Focused Input: {{value}}': '포커스된 입력: {{value}}',
  'Input: {{value}}': '입력: {{value}}',
  'Placeholder: {{value}}': '자리 표시자: {{value}}',
  'Cursor: {{position}}': '커서: {{position}}',
  'Selected {{value}}': '선택됨 {{value}}',
  'Disabled {{value}}': '사용 안 함 {{value}}',
  'Focused Toggle on: {{value}}': '포커스됨, 켜짐: {{value}}',
  'Focused Toggle off: {{value}}': '포커스됨, 꺼짐: {{value}}',
  'Toggle on: {{value}}': '켜짐: {{value}}',
  'Toggle off: {{value}}': '꺼짐: {{value}}',
  'Conversation cleared.': '대화를 지웠습니다.',
  '{{role}}: {{value}}': '{{role}}: {{value}}',
  'Revision {{value}}': '수정 {{value}}',
  Dialog: '대화상자',
  'Dialog closed. Focus: prompt.': '대화상자를 닫았습니다. 포커스: 프롬프트.',
  'Dialog closed.': '대화상자를 닫았습니다.',
  'Waiting for confirmation': '확인 대기 중',
  'Working. Escape to cancel.': '처리 중. Escape로 취소.',
  'History items {{start}}-{{end}} of {{total}}':
    '기록 {{start}}-{{end}} / {{total}}개',
  'Worktree: {{value}}': '워크트리: {{value}}',
  'Workflow mode: on': '워크플로 모드: 켜짐',
  'Workflow mode: on (unavailable)': '워크플로 모드: 켜짐(사용 불가)',
  'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.':
    'Shift+위/아래 또는 PageUp/Down으로 기록을 읽고, Ctrl+Home/End로 처음/최신으로 이동합니다.',
  "You've used up your weekly credits.{{reset}} You can wait or run /upgrade to get more credits.":
    '주간 크레딧을 모두 사용했습니다.{{reset}} 기다리거나 /upgrade를 실행해 크레딧을 더 받을 수 있습니다.',
  "You've used up your weekly credits.{{reset}} Please try again after the reset.":
    '주간 크레딧을 모두 사용했습니다.{{reset}} 재설정 후에 다시 시도하세요.',
  "You've used up your credits.{{reset}} Please try again after the reset.":
    '크레딧을 모두 사용했습니다.{{reset}} 재설정 후에 다시 시도하세요.',
  ' Your credits are expected to reset in {{time}}.':
    ' 크레딧은 {{time}} 후에 재설정될 예정입니다.',
  '{{days}} and {{hours}}': '{{days}} {{hours}}',
  '1 day': '1일',
  '{{count}} days': '{{count}}일',
  '1 hour': '1시간',
  '{{count}} hours': '{{count}}시간',
  Retry: '재시도',
  'Connecting…': '연결 중…',
  'Loading models from provider…': '제공자에서 모델을 불러오는 중…',
  'Could not list models. Enter model IDs manually.':
    '모델 목록을 가져오지 못했습니다. 모델 ID를 직접 입력하세요.',
  'Recommended models · provider list unavailable, showing built-ins':
    '추천 모델 · 제공자 목록을 가져올 수 없어 기본 모델을 표시합니다',
  'Generated UI': 'Generated UI(생성 UI)',
  'Enable bundled Generated UI in supported local sessions. Restart the owning session to apply changes.':
    '지원되는 로컬 세션에서 기본 제공 Generated UI를 사용합니다. 변경 사항을 적용하려면 해당 세션을 다시 시작하세요.',
  'Cannot disable an extension-provided MCP server here.':
    '확장에서 제공하는 MCP 서버는 여기에서 사용 중지할 수 없습니다.',
  'Cleared authentication for "{{name}}".':
    '"{{name}}"의 인증 정보를 지웠습니다.',
  'MCP "{{name}}" disabled for all projects.':
    'MCP "{{name}}"을(를) 모든 프로젝트에서 사용 중지했습니다.',
  'Enable extension "{{name}}" to manage this MCP server.':
    '이 MCP 서버를 관리하려면 확장 "{{name}}"을(를) 사용 설정하세요.',
  'Extension-provided MCP servers cannot be favorited.':
    '확장에서 제공하는 MCP 서버는 즐겨찾기에 추가할 수 없습니다.',
  'User level': '사용자 수준',
  'Project level': '프로젝트 수준',
  'Clipboard text exceeds the {{limit}} MiB limit. Try pasting less text.':
    '클립보드 텍스트가 {{limit}} MiB 제한을 초과합니다. 더 적은 양의 텍스트를 붙여넣어 보세요.',
  'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.':
    '네이티브 클립보드 모듈을 불러오지 못해 클립보드 이미지 붙여넣기를 사용할 수 없습니다. Qwen Code를 다시 설치하거나 npm 설치 방법을 사용하세요.',
  'Clipboard image paste is unavailable: no supported clipboard tool was reached. On Linux, install `wl-clipboard` (Wayland) or `xclip` (X11), or set DISPLAY/WAYLAND_DISPLAY if running headless.':
    '클립보드 이미지 붙여넣기를 사용할 수 없습니다. 지원되는 클립보드 도구에 연결하지 못했습니다. Linux에서는 `wl-clipboard`(Wayland) 또는 `xclip`(X11)을 설치하거나, 헤드리스로 실행 중이면 DISPLAY/WAYLAND_DISPLAY를 설정하세요.',
  ' · {{marketplace}} (Tab to clear)': ' · {{marketplace}} (Tab으로 지우기)',
  '"{{name}}" {{state}}.': '"{{name}}" {{state}}.',
  '(Tab / ←→ to switch)': '(Tab / ←→로 전환)',
  '+ Add new marketplace': '+ 새 마켓플레이스 추가',
  '+ Install a new extension': '+ 새 확장 설치',
  Actions: '작업',
  'Add Marketplace': '마켓플레이스 추가',
  'Add a marketplace in the Sources tab to discover extensions.':
    '확장을 찾으려면 소스 탭에서 마켓플레이스를 추가하세요.',
  'Add new': '새로 추가',
  'Add to Favorites': '즐겨찾기에 추가',
  'Added "{{name}}" to favorites.': '"{{name}}"을(를) 즐겨찾기에 추가했습니다.',
  'Added marketplace "{{name}}".':
    '마켓플레이스 "{{name}}"을(를) 추가했습니다.',
  'Adding...': '추가 중...',
  'Back to extension list': '확장 목록으로 돌아가기',
  'Browse extensions ({{count}})': '확장 찾아보기 ({{count}})',
  'By: {{a}}': '작성자: {{a}}',
  'Change scope': '범위 변경',
  'Change scope for "{{name}}":': '"{{name}}"의 범위 변경:',
  'Changing scope...': '범위 변경 중...',
  'Uninstalling "{{name}}"...': '"{{name}}" 제거 중...',
  'Update available for "{{name}}".': '"{{name}}"에 업데이트가 있습니다.',
  '"{{name}}" is already up to date.': '"{{name}}"은(는) 이미 최신입니다.',
  'Checking "{{name}}" for updates...': '"{{name}}" 업데이트 확인 중...',
  '"{{name}}" does not support update checks.':
    '"{{name}}"은(는) 업데이트 확인을 지원하지 않습니다.',
  '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).':
    '"{{name}}"은(는) 업데이트를 확인할 수 없습니다(Claude 마켓플레이스 플러그인은 다시 설치해야 업데이트됩니다).',
  'Failed to check "{{name}}" for updates.':
    '"{{name}}" 업데이트 확인에 실패했습니다.',
  'Claude plugin marketplace': 'Claude 플러그인 마켓플레이스',
  Commands: '명령',
  'Components:': '구성 요소:',
  'Mod:': 'Mod:',
  'not running: {{reason}}': '실행되지 않음: {{reason}}',
  'Skipped:': '건너뜀:',
  'hooks for {{events}}': '{{events}} 훅',
  'Failures:': '실패:',
  '{{count}} in this session, last: {{failure}}':
    '이 세션에서 {{count}}회, 최근: {{failure}}',
  'another Mod was disabled or removed; restart to run the rest':
    '다른 Mod가 비활성화되거나 제거되었습니다. 나머지를 실행하려면 다시 시작하세요',
  'Could not load this marketplace.': '이 마켓플레이스를 불러오지 못했습니다.',
  'Current: {{scope}}': '현재: {{scope}}',
  Disabled: '사용 안 함',
  Discover: '탐색',
  'Disabling "{{name}}"...': '"{{name}}" 사용 중지 중...',
  'Disabling MCP "{{name}}"...': 'MCP "{{name}}" 사용 중지 중...',
  'Discover extensions': '확장 탐색',
  'Discovering extensions...': '확장 탐색 중...',
  'Enabling "{{name}}"...': '"{{name}}" 사용 설정 중...',
  'Enabling MCP "{{name}}"...': 'MCP "{{name}}" 사용 설정 중...',
  'Enter extension source:': '확장 소스를 입력하세요:',
  'Enter marketplace source (Claude format):':
    '마켓플레이스 소스를 입력하세요(Claude 형식):',
  'Examples:': '예시:',
  'Extension details': '확장 세부 정보',
  'Extension v{{version}}': '확장 v{{version}}',
  'Extensions are not available in this environment.':
    '이 환경에서는 확장을 사용할 수 없습니다.',
  'Failed to open {{url}}': '{{url}}을(를) 열지 못했습니다',
  Favorites: '즐겨찾기',
  'Global (User Scope)': '전역(사용자 범위)',
  'Install Extension': '확장 설치',
  'Install for the current workspace (project scope)':
    '현재 작업 공간에 설치(프로젝트 범위)',
  'Install for you (user scope)': '나에게 설치(사용자 범위)',
  'Install {{count}} extension(s) to which scope?':
    '{{count}}개 확장을 어느 범위에 설치할까요?',
  Installed: '설치됨',
  'Installed extension "{{name}}".': '확장 "{{name}}"을(를) 설치했습니다.',
  'Installed extensions ({{count}}):': '설치된 확장 ({{count}}):',
  'Installed {{count}} extension(s).': '{{count}}개 확장을 설치했습니다.',
  '{{name}}: installed, but the scope rollback failed — it may be disabled at all scopes; re-enable it from the Installed tab.':
    '{{name}}: 설치되었지만 범위 롤백에 실패했습니다. 모든 범위에서 사용 중지되었을 수 있으니 설치됨 탭에서 다시 사용 설정하세요.',
  'Could not change scope, and the rollback also failed — "{{name}}" may be disabled at all scopes. Re-enable it from the Installed tab. ({{error}})':
    '범위를 변경하지 못했고 롤백도 실패했습니다. "{{name}}"이(가) 모든 범위에서 사용 중지되었을 수 있습니다. 설치됨 탭에서 다시 사용 설정하세요. ({{error}})',
  'Installed {{ok}}, failed {{fail}}: {{detail}}':
    '설치 {{ok}}개, 실패 {{fail}}개: {{detail}}',
  'Installing...': '설치 중...',
  'Last updated: {{date}}': '마지막 업데이트: {{date}}',
  MCP: 'MCP',
  'MCP "{{name}}" {{state}}.': 'MCP "{{name}}" {{state}}.',
  'MCP servers': 'MCP 서버',
  'Mark for Update': '업데이트 대상으로 표시',
  Marketplaces: '마켓플레이스',
  'No extensions discovered.': '발견된 확장이 없습니다.',
  'No extensions match your search.': '검색과 일치하는 확장이 없습니다.',
  'No extensions or marketplaces added yet.':
    '아직 추가된 확장이나 마켓플레이스가 없습니다.',
  'No homepage available.': '사용 가능한 홈페이지가 없습니다.',
  'No installable extensions selected.':
    '설치할 수 있는 확장이 선택되지 않았습니다.',
  'No plugins or MCP servers installed.':
    '설치된 플러그인이나 MCP 서버가 없습니다.',
  None: '없음',
  'Note: Uninstall permanently removes this extension.':
    '참고: 제거하면 이 확장이 영구적으로 삭제됩니다.',
  'Open homepage': '홈페이지 열기',
  'Project (Workspace)': '프로젝트(작업 공간)',
  'Refreshed {{count}} extension(s).': '{{count}}개 확장을 새로 고쳤습니다.',
  'Remove from Favorites': '즐겨찾기에서 제거',
  'Remove marketplace': '마켓플레이스 제거',
  'Remove marketplace "{{name}}"?': '마켓플레이스 "{{name}}"을(를) 제거할까요?',
  'Removed "{{name}}" from favorites.':
    '"{{name}}"을(를) 즐겨찾기에서 제거했습니다.',
  'Removed marketplace "{{name}}".':
    '마켓플레이스 "{{name}}"을(를) 제거했습니다.',
  'Scope:': '범위:',
  'Set "{{name}}" scope to {{scope}}.':
    '"{{name}}"의 범위를 {{scope}}(으)로 설정했습니다.',
  Sources: '소스',
  'Type to search · Space to toggle · Enter to view · Ctrl+R refresh · Esc to go back':
    '입력하여 검색 · Space로 전환 · Enter로 보기 · Ctrl+R로 새로 고침 · Esc로 돌아가기',
  Uninstall: '제거',
  'Uninstalled "{{name}}".': '"{{name}}"을(를) 제거했습니다.',
  'Update Now': '지금 업데이트',
  'Update marketplace': '마켓플레이스 업데이트',
  'Update marketplace (last updated {{date}})':
    '마켓플레이스 업데이트(마지막 업데이트 {{date}})',
  'Could not update marketplace "{{name}}".':
    '마켓플레이스 "{{name}}"을(를) 업데이트하지 못했습니다.',
  'Updated "{{name}}".': '"{{name}}"을(를) 업데이트했습니다.',
  'Updated marketplace "{{name}}".':
    '마켓플레이스 "{{name}}"을(를) 업데이트했습니다.',
  'Use the Discover tab to find and install plugins.':
    '탐색 탭에서 플러그인을 찾아 설치하세요.',
  'Version: {{v}}': '버전: {{v}}',
  'Will install:': '설치할 항목:',
  'Would open: {{url}}': '열 주소: {{url}}',
  'Y/Enter to confirm · N/Esc to cancel': 'Y/Enter로 확인 · N/Esc로 취소',
  'Press R to retry · Esc to go back': 'R을 눌러 재시도 · Esc로 돌아가기',
  'Enter to select · R refresh · Esc to go back':
    'Enter로 선택 · R로 새로 고침 · Esc로 돌아가기',
  'from {{marketplace}}': '{{marketplace}}에서',
  installed: '설치됨',
  '{{count}} Agents': '에이전트 {{count}}개',
  '{{count}} Workflows': '워크플로 {{count}}개',
  '{{count}} Commands': '명령 {{count}}개',
  '{{count}} MCP': 'MCP {{count}}개',
  '{{count}} Skills': '스킬 {{count}}개',
  '{{count}} available extensions': '사용 가능한 확장 {{count}}개',
  '↑ more above': '↑ 위에 더 있음',
  '↑↓ navigate · Enter open · d remove marketplace · Esc close':
    '↑↓ 이동 · Enter 열기 · d 마켓플레이스 제거 · Esc 닫기',
  '↑↓ navigate · Enter select · Esc close': '↑↓ 이동 · Enter 선택 · Esc 닫기',
  '↑↓ navigate · Enter select · d remove marketplace · Esc close':
    '↑↓ 이동 · Enter 선택 · d 마켓플레이스 제거 · Esc 닫기',
  '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close':
    '↑↓ 이동 · Space 사용/중지 · f 즐겨찾기 · Enter 세부 정보 · Esc 닫기',
  '↓ more below': '↓ 아래에 더 있음',
  '⚠ Make sure you trust an extension before installing, updating, or using it. We cannot verify what MCP servers, files, or other software an extension includes, or that it works as intended. See the extension homepage for more information.':
    '⚠ 확장을 설치, 업데이트 또는 사용하기 전에 신뢰할 수 있는지 확인하세요. 확장에 포함된 MCP 서버, 파일 또는 기타 소프트웨어를 검증할 수 없으며, 의도한 대로 동작하는지도 보장할 수 없습니다. 자세한 내용은 확장 홈페이지를 확인하세요.',
  'toolDisplayName.Exec': '코드 실행',
  'toolDisplayName.Edit': '편집',
  'toolDisplayName.WriteFile': '파일 쓰기',
  'toolDisplayName.ReadFile': '파일 읽기',
  'toolDisplayName.ZoomImage': '이미지 확대',
  'toolDisplayName.Grep': 'Grep',
  'toolDisplayName.Glob': 'Glob',
  'toolDisplayName.Shell': '명령 실행',
  'toolDisplayName.Shell Command': 'Shell 명령',
  'toolDisplayName.TodoList': '할 일 목록',
  'toolDisplayName.Goal': '목표',
  'toolDisplayName.UpdateGoal': '목표 업데이트',
  'toolDisplayName.ProposeGoal': '목표 제안',
  'toolDisplayName.SaveMemory': '메모리 저장',
  'toolDisplayName.ManageMemory': '메모리 관리',
  'toolDisplayName.SearchMemory': '메모리 검색',
  'toolDisplayName.Agent': '에이전트',
  'toolDisplayName.Advisor': '어드바이저',
  'toolDisplayName.Artifact': '아티팩트',
  'toolDisplayName.RecordArtifact': '아티팩트 기록',
  'toolDisplayName.RecordSource': '출처 기록',
  'toolDisplayName.ReportFindings': '검토 결과 보고',
  'toolDisplayName.DisplayImage': '이미지 표시',
  'toolDisplayName.PruneToolResult': '도구 결과 정리',
  'toolDisplayName.Skill': '스킬',
  'toolDisplayName.EnterPlanMode': '계획 모드 진입',
  'toolDisplayName.ExitPlanMode': '계획 모드 종료',
  'toolDisplayName.WebFetch': '웹 가져오기',
  'toolDisplayName.WebSearch': '웹 검색',
  'toolDisplayName.ListFiles': '파일 목록',
  'toolDisplayName.Lsp': 'LSP',
  'toolDisplayName.AskUserQuestion': '사용자에게 질문',
  'toolDisplayName.AskUserQuestionAsync': '사용자에게 비동기 질문',
  'toolDisplayName.WaitForUserInput': '사용자 입력 대기',
  'toolDisplayName.CronCreate': '예약 작업 생성',
  'toolDisplayName.CronList': '예약 작업 목록',
  'toolDisplayName.CronDelete': '예약 작업 삭제',
  'toolDisplayName.AutofixPr': 'PR 자동 수정',
  'toolDisplayName.LoopWakeup': '루프 깨우기',
  'toolDisplayName.CreateSubSession': '하위 세션 생성',
  'toolDisplayName.ListSubSessions': '하위 세션 목록',
  'toolDisplayName.WaitSubSessions': '하위 세션 대기',
  'toolDisplayName.ListAgents': '에이전트 목록',
  'toolDisplayName.TaskCreate': '작업 생성',
  'toolDisplayName.TaskUpdate': '작업 업데이트',
  'toolDisplayName.TaskList': '작업 목록',
  'toolDisplayName.TaskStop': '작업 중지',
  'toolDisplayName.TeamCreate': '팀 생성',
  'toolDisplayName.TeamDelete': '팀 삭제',
  'toolDisplayName.TeamPlanApproval': '팀 계획 승인',
  'toolDisplayName.SendMessage': '메시지 보내기',
  'toolDisplayName.RequestShutdown': '종료 요청',
  'toolDisplayName.StructuredOutput': '구조화된 출력',
  'toolDisplayName.Monitor': '모니터',
  'toolDisplayName.NotebookEdit': 'Notebook 편집',
  'toolDisplayName.ToolSearch': '도구 검색',
  'toolDisplayName.ToolCall': '도구 호출',
  'toolDisplayName.EnterWorktree': '워크트리 진입',
  'toolDisplayName.ExitWorktree': '워크트리 종료',
  'toolDisplayName.Workflow': '워크플로',
  'toolDisplayName.ReadMcpResource': 'MCP 리소스 읽기',
  'toolDisplayName.McpEvents': 'MCP 이벤트',
  'toolDisplayName.SubscribeMcpEvent': 'MCP 이벤트 구독',
  'toolDisplayName.ImageGen': '이미지 생성',
  'toolDisplayName.VideoGen': '동영상 생성',
  'toolDisplayName.DownsampleImage': '이미지 다운샘플',
  'toolDisplayName.DownscaleVideo': '동영상 축소',
  'toolDisplayName.DownsampleAudio': '오디오 다운샘플',
  'toolDisplayName.ExtractKeyframes': '키프레임 추출',
  'toolDisplayName.ExtractAudio': '오디오 추출',
  'toolDisplayName.ClipVideo': '동영상 자르기',
  'toolDisplayName.ClipImage': '이미지 자르기',
  'toolDisplayName.ClipAudio': '오디오 자르기',
  'toolDisplayName.CaptionImage': '이미지 설명',
  'toolDisplayName.CaptionAudio': '오디오 설명',
  'toolDisplayName.OcrImage': '이미지 문자 인식',
  'toolDisplayName.UnderstandVideoSegments': '동영상 구간 이해',
  'toolDisplayName.ConvertImage': '이미지 변환',
  'toolDisplayName.TranscribeAudio': '오디오 전사',
  'toolDisplayName.RecallMediaMemory': '미디어 메모리 불러오기',
  'toolDisplayName.GetContextRemaining': '남은 컨텍스트 확인',
  '[fixed-only: runs via media policies, not the model]':
    '[고정 전용: 미디어 정책으로 실행되며 모델이 호출하지 않음]',
  '↑ to manage attachments': '↑로 첨부 파일 관리',
  '← → select, Delete to remove, ↓ to exit':
    '← →로 선택, Delete로 제거, ↓로 종료',
  'Attachments: ': '첨부 파일: ',
  'Basics:': '기본:',
  'Add context': '컨텍스트 추가',
  'Use {{symbol}} to specify files for context (e.g., {{example}}) to target specific files or folders.':
    '컨텍스트로 쓸 파일을 {{symbol}}로 지정하세요(예: {{example}}). 특정 파일이나 폴더를 대상으로 할 수 있습니다.',
  '@': '@',
  '@src/myFile.ts': '@src/myFile.ts',
  'Shell mode': 'Shell 모드',
  'YOLO mode': 'YOLO 모드',
  'Auto mode': '자동 모드',
  'auto_mode.entry_notice':
    '자동 모드가 켜졌습니다.\n   LLM 분류기가 각 도구 호출을 평가합니다. 안전한 작업은 자동 승인되고,\n   위험한 작업은 차단됩니다. 종료: Shift+Tab 또는 /approval-mode default.',
  'plan mode': '계획 모드',
  'auto-accept edits': '편집 자동 수락',
  'Accepting edits': '편집 수락 중',
  '(shift + tab to cycle)': '(Shift + Tab으로 전환)',
  '(tab to cycle)': '(Tab으로 전환)',
  'Execute shell commands via {{symbol}} (e.g., {{example1}}) or use natural language (e.g., {{example2}}).':
    '{{symbol}}로 셸 명령을 실행하거나(예: {{example1}}) 자연어를 사용하세요(예: {{example2}}).',
  '!': '!',
  '!npm run start': '!npm run start',
  'start server': '서버 시작',
  'Commands:': '명령:',
  'shell command': '셸 명령',
  'Model Context Protocol command (from external servers)':
    'Model Context Protocol 명령(외부 서버)',
  'Keyboard Shortcuts:': '키보드 단축키:',
  'Toggle this help display': '이 도움말 표시 전환',
  'Toggle shell mode': '셸 모드 전환',
  'Open command menu': '명령 메뉴 열기',
  'Add file context': '파일 컨텍스트 추가',
  'Accept suggestion / Autocomplete': '제안 수락 / 자동 완성',
  'Reverse search history': '기록 역방향 검색',
  'Press ? again to close': '?를 다시 눌러 닫기',
  'for shell mode': '셸 모드',
  'for commands': '명령',
  'for file paths': '파일 경로',
  'to clear input': '입력 지우기',
  'to cycle approvals': '승인 모드 전환',
  'to quit': '종료',
  'for newline': '줄바꿈',
  'to clear screen': '화면 지우기',
  'to search history': '기록 검색',
  'to paste images': '이미지 붙여넣기',
  'for external editor': '외부 편집기',
  'to expand details': '세부 정보 펼치기',
  'Jump through words in the input': '입력란에서 단어 단위로 이동',
  'Close dialogs, cancel requests, or quit application':
    '대화 상자 닫기, 요청 취소 또는 앱 종료',
  'New line': '줄바꿈',
  'New line (Alt+Enter works for certain linux distros)':
    '줄바꿈(일부 Linux 배포판에서는 Alt+Enter 사용)',
  'Clear the screen': '화면 지우기',
  'Open input in external editor': '외부 편집기에서 입력 열기',
  'Send message': '메시지 보내기',
  'Initializing...': '초기화 중...',
  'Connecting to MCP servers... ({{connected}}/{{total}})':
    'MCP 서버에 연결 중... ({{connected}}/{{total}})',
  'Type your message or @path/to/file': '메시지를 입력하거나 @path/to/file',
  '? for shortcuts': '?로 단축키 표시',
  'Pasting…': '붙여넣는 중…',
  "Press 'i' for INSERT mode and 'Esc' for NORMAL mode.":
    "'i'를 누르면 INSERT 모드, 'Esc'를 누르면 NORMAL 모드입니다.",
  'Cancel operation / Clear input (double press)':
    '작업 취소 / 입력 지우기(두 번 누르기)',
  'Cycle approval modes': '승인 모드 전환',
  'Cycle through your prompt history': '프롬프트 기록 순환',
  'For a full list of shortcuts, see {{docPath}}':
    '전체 단축키 목록은 {{docPath}}를 참조하세요',
  'docs/keyboard-shortcuts.md': 'docs/keyboard-shortcuts.md',
  'for help on Qwen Code': 'Qwen Code 도움말',
  'show version info': '버전 정보 표시',
  'show paths for current session files and logs':
    '현재 세션 파일 및 로그 경로 표시',
  'submit a bug report': '버그 신고 제출',
  Status: '상태',
  'Qwen Code': 'Qwen Code',
  Runtime: '런타임',
  OS: 'OS',
  Auth: '인증',
  Model: '모델',
  'Fast Model': '고속 모델',
  Sandbox: '샌드박스',
  'Session ID': '세션 ID',
  'Base URL': '기본 URL',
  Proxy: '프록시',
  'Memory Usage': '메모리 사용량',
  'IDE Client': 'IDE 클라이언트',
  'Analyzes the project and creates a tailored QWEN.md file.':
    '프로젝트를 분석하고 맞춤 QWEN.md 파일을 만듭니다.',
  'List available Qwen Code tools. Usage: /tools [desc]':
    '사용 가능한 Qwen Code 도구를 나열합니다. 사용법: /tools [desc]',
  'Open the skills panel (browse, search, toggle, pick).':
    '스킬 패널을 엽니다(탐색, 검색, 전환, 선택).',
  'Move this session to a new working directory':
    '이 세션을 새 작업 디렉터리로 이동합니다',
  'Wait for background agents to finish or stop them in /tasks before changing directories.':
    '디렉터리를 변경하기 전에 백그라운드 에이전트가 끝나기를 기다리거나 /tasks에서 중지하세요.',
  'Manage Skills': '스킬 관리',
  'Skills configuration saved.': '스킬 설정을 저장했습니다.',
  'Skills configuration saved, but refresh failed: {{error}}. Restart to ensure the new state is applied.':
    '스킬 설정을 저장했지만 새로 고침에 실패했습니다: {{error}}. 새 상태가 적용되도록 다시 시작하세요.',
  'Workspace is untrusted; workspace settings are ignored by the merged config. Run /trust first to persist skills changes here, or edit ~/.qwen/settings.json directly to manage skills at user scope.':
    '워크스페이스가 신뢰되지 않아 병합된 설정에서 워크스페이스 설정이 무시됩니다. 여기서 스킬 변경을 유지하려면 먼저 /trust를 실행하거나, 사용자 범위에서 스킬을 관리하려면 ~/.qwen/settings.json을 직접 편집하세요.',
  'SkillManager not available.': 'SkillManager를 사용할 수 없습니다.',
  'Loading skills…': '스킬 로드 중…',
  'Failed to load skills: {{error}}': '스킬을 로드하지 못했습니다: {{error}}',
  'Failed to save skills configuration: {{error}}':
    '스킬 설정을 저장하지 못했습니다: {{error}}',
  'All available skills are disabled. Edit ~/.qwen/settings.json or .qwen/settings.json (skills.disabled) to re-enable.':
    '사용 가능한 모든 스킬이 비활성화되어 있습니다. 다시 사용하려면 ~/.qwen/settings.json 또는 .qwen/settings.json (skills.disabled)을 편집하세요.',
  'Press esc to close.': 'esc를 눌러 닫으세요.',
  '{{count}} skills · ': '{{count}}개 스킬 · ',
  '{{matched}} / {{total}} skills · ': '{{matched}} / {{total}}개 스킬 · ',
  'Space toggle · Enter pick (fill input) · Esc save & exit · workspace scope':
    'Space 전환 · Enter 선택(입력란 채우기) · Esc 저장 후 종료 · 워크스페이스 범위',
  'Search:': '검색:',
  'type to filter…': '입력하여 필터…',
  'No skills are currently available.': '현재 사용 가능한 스킬이 없습니다.',
  'No skills match the search.': '검색과 일치하는 스킬이 없습니다.',
  'Locked by settings entries you cannot toggle here:':
    '여기에서는 전환할 수 없는 설정 항목으로 잠겨 있습니다:',
  '{{count}} locked not shown': '잠긴 {{count}}개 숨김',
  'higher scope': '상위 범위',
  '  {{name}} {{description}}  [locked: {{scope}}]':
    '  {{name}} {{description}}  [잠김: {{scope}}]',
  '↑/↓ navigate · backspace edits search': '↑/↓ 이동 · backspace로 검색 수정',
  Bundled: '기본 제공',
  'Available Qwen Code CLI tools:': '사용 가능한 Qwen Code CLI 도구:',
  'No tools available': '사용 가능한 도구 없음',
  'View or change the approval mode for tool usage':
    '도구 사용 승인 모드 보기 또는 변경',
  'Invalid approval mode "{{arg}}". Valid modes: {{modes}}':
    '잘못된 승인 모드 "{{arg}}". 유효한 모드: {{modes}}',
  'Approval mode set to "{{mode}}"': '승인 모드를 "{{mode}}"로 설정했습니다',
  'View or change the language setting': '언어 설정 보기 또는 변경',
  'List background tasks (text dump — interactive dialog opens via the footer pill)':
    '백그라운드 작업 나열(텍스트 출력 — 대화형 대화 상자는 바닥글 표시에서 열림)',
  'Delete a previous session': '이전 세션 삭제',
  'Run installation and environment diagnostics': '설치 및 환경 진단 실행',
  'Browse dynamic model catalogs and choose which models stay enabled locally':
    '동적 모델 카탈로그를 둘러보고 로컬에서 켜 둘 모델을 선택합니다',
  'Generate a one-line session recap now': '지금 한 줄 세션 요약을 생성합니다',
  'Rename the current conversation. --auto lets the fast model pick a title.':
    '현재 대화의 이름을 바꿉니다. --auto를 사용하면 고속 모델이 제목을 정합니다.',
  'Rewind conversation to a previous turn': '대화를 이전 턴으로 되돌립니다',
  'Rewind Conversation': '대화 되돌리기',
  'No user turns to rewind to.': '되돌릴 사용자 턴이 없습니다.',
  'Rewind to: ': '되돌릴 위치: ',
  'Restore code and conversation': '코드와 대화 복원',
  'Restore conversation only': '대화만 복원',
  'Restore code only': '코드만 복원',
  'Never mind': '취소',
  'Computing file changes...': '파일 변경 계산 중...',
  'Restoring...': '복원 중...',
  'Restored {{count}} file(s).': '{{count}}개 파일을 복원했습니다.',
  'Failed to restore files: {{error}}': '파일을 복원하지 못했습니다: {{error}}',
  'Rewind failed: {{error}}': '되돌리기에 실패했습니다: {{error}}',
  'Cannot rewind conversation: no active model client.':
    '대화를 되돌릴 수 없습니다: 활성 모델 클라이언트가 없습니다.',
  'Code restored, but conversation could not be rewound (no active client).':
    '코드는 복원했지만 대화를 되돌리지 못했습니다(활성 클라이언트 없음).',
  'Conversation rewound. Edit your prompt and press Enter to continue.':
    '대화를 되돌렸습니다. 프롬프트를 수정한 뒤 Enter를 눌러 계속하세요.',
  'Rewinding does not affect files edited manually or via shell commands.':
    '되돌리기는 수동으로 편집했거나 셸 명령으로 변경한 파일에는 영향을 주지 않습니다.',
  'Cannot rewind to a turn that was compressed. Try a more recent turn.':
    '압축된 턴으로는 되돌릴 수 없습니다. 더 최근 턴을 시도하세요.',
  'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.':
    '이 턴으로 대화를 되돌릴 수 없습니다. 모델 기록과 더 이상 일치하지 않습니다(예: 재시도 후). 더 최근 턴을 시도하세요.',
  'Cannot safely restore {{files}}. The files changed or their history is incomplete.':
    '{{files}}을(를) 안전하게 복원할 수 없습니다. 파일이 변경되었거나 기록이 불완전합니다.',
  'File restore is unavailable for this turn (no captured file changes, or this turn predates the current session).':
    '이 턴에서는 파일을 복원할 수 없습니다(기록된 파일 변경이 없거나, 현재 세션보다 이전 턴입니다).',
  '(+{{insertions}} -{{deletions}} in {{count}} file)':
    '(파일 {{count}}개에서 +{{insertions}} -{{deletions}})',
  '(+{{insertions}} -{{deletions}} in {{count}} files)':
    '(파일 {{count}}개에서 +{{insertions}} -{{deletions}})',
  'Failed to restore {{count}} file(s): {{files}}':
    '{{count}}개 파일을 복원하지 못했습니다: {{files}}',
  'Cannot restore files: this turn was created before file checkpointing was enabled.':
    '파일을 복원할 수 없습니다: 이 턴은 파일 체크포인트가 켜지기 전에 만들어졌습니다.',
  'No files needed to be restored.': '복원할 파일이 없습니다.',
  '↑↓ to navigate · Enter to select · Esc to go back':
    '↑↓ 이동 · Enter 선택 · Esc 뒤로',
  '↑↓ to navigate · Enter to select · Esc to cancel':
    '↑↓ 이동 · Enter 선택 · Esc 취소',
  'Enter/Y to confirm · Esc/N to go back': 'Enter/Y 확인 · Esc/N 뒤로',
  'change the theme': '테마 변경',
  'Select Theme': '테마 선택',
  Preview: '미리보기',
  '(Use Enter to select, Tab to configure scope)':
    '(Enter로 선택, Tab으로 범위 설정)',
  '(Use Enter to apply scope, Tab to go back)':
    '(Enter로 범위 적용, Tab으로 뒤로)',
  'Theme configuration unavailable due to NO_COLOR env variable.':
    'NO_COLOR 환경 변수 때문에 테마 설정을 사용할 수 없습니다.',
  'Theme "{{themeName}}" not found.':
    '테마 "{{themeName}}"을 찾을 수 없습니다.',
  'Theme "{{themeName}}" not found in selected scope.':
    '선택한 범위에서 테마 "{{themeName}}"을 찾을 수 없습니다.',
  'Clear conversation history and free up context':
    '대화 기록을 지우고 컨텍스트를 확보합니다',
  'Compresses the context by replacing it with a summary.':
    '컨텍스트를 요약으로 바꿔 압축합니다.',
  'Fast context compression without AI. Strips old tool outputs and thinking parts.':
    'AI 없이 빠르게 컨텍스트를 압축합니다. 오래된 도구 출력과 thinking 부분을 제거합니다.',
  'open full Qwen Code documentation in your browser':
    '브라우저에서 전체 Qwen Code 문서 열기',
  'Configuration not available.': '설정을 사용할 수 없습니다.',
  'Connect an LLM provider': 'LLM 제공자 연결',
  'Copy to clipboard: reply, code (by lang), LaTeX, or Mermaid. N = Nth-latest message, index = block number':
    '클립보드에 복사: 답장, 코드(언어별), LaTeX 또는 Mermaid. N = 최근 N번째 메시지, index = 블록 번호',
  'Show working-tree change stats versus HEAD':
    'HEAD 대비 작업 트리 변경 통계 표시',
  'Could not determine current working directory.':
    '현재 작업 디렉터리를 확인할 수 없습니다.',
  'Failed to compute git diff stats': 'git diff 통계를 계산하지 못했습니다',
  'No diff available. Either this is not a git repository, HEAD is missing, or a merge/rebase/cherry-pick/revert is in progress.':
    'diff를 사용할 수 없습니다. git 저장소가 아니거나, HEAD가 없거나, merge/rebase/cherry-pick/revert가 진행 중입니다.',
  'Clean working tree — no changes against HEAD.':
    '깨끗한 작업 트리 — HEAD 대비 변경 없음.',
  '{{count}} file changed, +{{added}} / -{{removed}}':
    '{{count}}개 파일 변경, +{{added}} / -{{removed}}',
  '{{count}} files changed, +{{added}} / -{{removed}}':
    '{{count}}개 파일 변경, +{{added}} / -{{removed}}',
  '{{count}} file changed': '{{count}}개 파일 변경',
  '{{count}} files changed': '{{count}}개 파일 변경',
  '…and {{hidden}} more (showing first {{shown}})':
    '…외 {{hidden}}개 더 있음(처음 {{shown}}개 표시)',
  '(binary)': '(바이너리)',
  '(binary, new)': '(바이너리, 새 파일)',
  '(new)': '(새 파일)',
  '(new, partial)': '(새 파일, 부분)',
  '(deleted)': '(삭제됨)',
  '(binary, deleted)': '(바이너리, 삭제됨)',
  'Manage subagents for specialized task delegation.':
    '전문 작업 위임을 위한 서브에이전트를 관리합니다.',
  'Manage existing subagents (view, edit, delete).':
    '기존 서브에이전트를 관리합니다(보기, 편집, 삭제).',
  'Create a new subagent with guided setup.':
    '안내 설정으로 새 서브에이전트를 만듭니다.',
  'Create a reusable skill from a knowledge source (file, URL, conversation, or text).':
    '지식 소스(파일, URL, 대화 또는 텍스트)에서 재사용 가능한 스킬을 만듭니다.',
  'The current model or provider does not support native video input for /learn. Switch to a video-capable model on an OpenAI-compatible provider and try again.':
    '현재 모델 또는 제공자는 /learn의 네이티브 비디오 입력을 지원하지 않습니다. OpenAI 호환 제공자의 비디오 지원 모델로 전환한 뒤 다시 시도하세요.',
  'YouTube page URLs cannot be sent as native video input. Download the video into your workspace and pass the local video file path to /learn.':
    'YouTube 페이지 URL은 네이티브 비디오 입력으로 보낼 수 없습니다. 비디오를 워크스페이스에 다운로드한 뒤 로컬 비디오 파일 경로를 /learn에 전달하세요.',
  'The local video could not be attached for /learn.':
    '/learn용 로컬 비디오를 첨부하지 못했습니다.',
  Agents: '에이전트',
  'Choose Action': '작업 선택',
  'Edit {{name}}': '{{name}} 편집',
  'Edit Tools: {{name}}': '도구 편집: {{name}}',
  'Edit Color: {{name}}': '색 편집: {{name}}',
  'Delete {{name}}': '{{name}} 삭제',
  'Unknown Step': '알 수 없는 단계',
  'Esc to close': 'Esc로 닫기',
  Transcript: '대화 기록',
  'Read {{count}} file': '{{count}}개 파일 읽음',
  'Read {{count}} files': '{{count}}개 파일 읽음',
  'Reading {{count}} file': '{{count}}개 파일 읽는 중',
  'Reading {{count}} files': '{{count}}개 파일 읽는 중',
  'Edited {{count}} file': '{{count}}개 파일 편집함',
  'Edited {{count}} files': '{{count}}개 파일 편집함',
  'Editing {{count}} file': '{{count}}개 파일 편집 중',
  'Editing {{count}} files': '{{count}}개 파일 편집 중',
  'Wrote {{count}} file': '{{count}}개 파일 씀',
  'Wrote {{count}} files': '{{count}}개 파일 씀',
  'Writing {{count}} file': '{{count}}개 파일 쓰는 중',
  'Writing {{count}} files': '{{count}}개 파일 쓰는 중',
  'Searched {{count}} pattern': '{{count}}개 패턴 검색함',
  'Searched {{count}} patterns': '{{count}}개 패턴 검색함',
  'Searching {{count}} pattern': '{{count}}개 패턴 검색 중',
  'Searching {{count}} patterns': '{{count}}개 패턴 검색 중',
  'Listed {{count}} directory': '{{count}}개 디렉터리 나열함',
  'Listed {{count}} directories': '{{count}}개 디렉터리 나열함',
  'Listing {{count}} directory': '{{count}}개 디렉터리 나열 중',
  'Listing {{count}} directories': '{{count}}개 디렉터리 나열 중',
  'Ran {{count}} command': '{{count}}개 명령 실행함',
  'Ran {{count}} commands': '{{count}}개 명령 실행함',
  'Running {{count}} command': '{{count}}개 명령 실행 중',
  'Running {{count}} commands': '{{count}}개 명령 실행 중',
  'Ran {{count}} agent': '{{count}}개 에이전트 실행함',
  'Ran {{count}} agents': '{{count}}개 에이전트 실행함',
  'Running {{count}} agent': '{{count}}개 에이전트 실행 중',
  'Running {{count}} agents': '{{count}}개 에이전트 실행 중',
  'Used {{count}} tool': '{{count}}개 도구 사용함',
  'Used {{count}} tools': '{{count}}개 도구 사용함',
  'Using {{count}} tool': '{{count}}개 도구 사용 중',
  'Using {{count}} tools': '{{count}}개 도구 사용 중',
  'Enter to select, ↑↓ to navigate, Esc to close':
    'Enter로 선택, ↑↓로 이동, Esc로 닫기',
  'Esc to go back': 'Esc로 뒤로',
  'Enter to confirm, Esc to cancel': 'Enter로 확인, Esc로 취소',
  'Enter to select, ↑↓ to navigate, Esc to go back':
    'Enter로 선택, ↑↓로 이동, Esc로 뒤로',
  'Enter to submit, Esc to go back': 'Enter로 제출, Esc로 뒤로',
  'Invalid step: {{step}}': '잘못된 단계: {{step}}',
  'No subagents found.': '서브에이전트를 찾을 수 없습니다.',
  "Use '/agents create' to create your first subagent.":
    "첫 서브에이전트를 만들려면 '/agents create'를 사용하세요.",
  '(built-in)': '(기본 제공)',
  '(overridden by project level agent)': '(프로젝트 수준 에이전트가 재정의함)',
  'Project Level ({{path}})': '프로젝트 수준 ({{path}})',
  'User Level ({{path}})': '사용자 수준 ({{path}})',
  'Built-in Agents': '기본 제공 에이전트',
  'Extension Agents': '확장 에이전트',
  'Using: {{count}} agents': '사용 중: {{count}}개 에이전트',
  'View Agent': '에이전트 보기',
  'Edit Agent': '에이전트 편집',
  'Delete Agent': '에이전트 삭제',
  Back: '뒤로',
  'No agent selected': '선택된 에이전트 없음',
  'File Path: ': '파일 경로: ',
  'Tools: ': '도구: ',
  'Color: ': '색: ',
  'Description:': '설명:',
  'System Prompt:': '시스템 프롬프트:',
  'Open in editor': '편집기에서 열기',
  'Edit tools': '도구 편집',
  'Edit color': '색 편집',
  '✗ Error:': '✗ 오류:',
  'Are you sure you want to delete agent "{{name}}"?':
    '에이전트 "{{name}}"을 삭제하시겠습니까?',
  'Project Level (.qwen/agents/)': '프로젝트 수준 (.qwen/agents/)',
  'User Level (~/.qwen/agents/)': '사용자 수준 (~/.qwen/agents/)',
  '✓ Subagent Created Successfully!': '✓ 서브에이전트를 만들었습니다!',
  'Subagent "{{name}}" has been saved to {{level}} level.':
    '서브에이전트 "{{name}}"을 {{level}} 수준에 저장했습니다.',
  'Name: ': '이름: ',
  'Location: ': '위치: ',
  '✗ Error saving subagent:': '✗ 서브에이전트 저장 오류:',
  'Warnings:': '경고:',
  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent':
    '이름 "{{name}}"이 {{level}} 수준에 이미 있습니다. 기존 서브에이전트를 덮어씁니다',
  'Name "{{name}}" exists at user level - project level will take precedence':
    '이름 "{{name}}"이 사용자 수준에 있습니다. 프로젝트 수준이 우선합니다',
  'Name "{{name}}" exists at project level - existing subagent will take precedence':
    '이름 "{{name}}"이 프로젝트 수준에 있습니다. 기존 서브에이전트가 우선합니다',
  'Description is over {{length}} characters':
    '설명이 {{length}}자를 초과합니다',
  'System prompt is over {{length}} characters':
    '시스템 프롬프트가 {{length}}자를 초과합니다',
  'Step {{n}}: Choose Location': '{{n}}단계: 위치 선택',
  'Step {{n}}: Choose Generation Method': '{{n}}단계: 생성 방법 선택',
  'Generate with Qwen Code (Recommended)': 'Qwen Code로 생성(권장)',
  'Manual Creation': '수동 생성',
  'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)':
    '이 서브에이전트가 무엇을 하고 언제 사용되어야 하는지 설명하세요. (자세히 적을수록 결과가 좋습니다)',
  'e.g., Expert code reviewer that reviews code based on best practices...':
    '예: 모범 사례에 따라 코드를 검토하는 전문 코드 리뷰어...',
  'Generating subagent configuration...': '서브에이전트 설정 생성 중...',
  'Failed to generate subagent: {{error}}':
    '서브에이전트를 생성하지 못했습니다: {{error}}',
  'Step {{n}}: Describe Your Subagent': '{{n}}단계: 서브에이전트 설명',
  'Step {{n}}: Enter Subagent Name': '{{n}}단계: 서브에이전트 이름 입력',
  'Step {{n}}: Enter System Prompt': '{{n}}단계: 시스템 프롬프트 입력',
  'Step {{n}}: Enter Description': '{{n}}단계: 설명 입력',
  'Step {{n}}: Select Tools': '{{n}}단계: 도구 선택',
  'All Tools (Default)': '모든 도구(기본값)',
  'All Tools': '모든 도구',
  'Read-only Tools': '읽기 전용 도구',
  'Read & Edit Tools': '읽기 및 편집 도구',
  'Read & Edit & Execution Tools': '읽기, 편집 및 실행 도구',
  'All tools selected, including MCP tools':
    'MCP 도구를 포함한 모든 도구가 선택됨',
  'Selected tools:': '선택된 도구:',
  'Read-only tools:': '읽기 전용 도구:',
  'Edit tools:': '편집 도구:',
  'Execution tools:': '실행 도구:',
  'Step {{n}}: Choose Background Color': '{{n}}단계: 배경색 선택',
  'Step {{n}}: Confirm and Save': '{{n}}단계: 확인 후 저장',
  'Esc to cancel': 'Esc로 취소',
  'Press Enter to save, e to save and edit, Esc to go back':
    'Enter로 저장, e로 저장 후 편집, Esc로 돌아가기',
  'Press Enter to continue, {{navigation}}Esc to {{action}}':
    'Enter로 계속, {{navigation}}Esc로 {{action}}',
  cancel: '취소',
  'go back': '돌아가기',
  '↑↓ to navigate, ': '↑↓ 이동, ',
  'Enter a clear, unique name for this subagent.':
    '이 서브에이전트의 명확하고 고유한 이름을 입력하세요.',
  'e.g., Code Reviewer': '예: 코드 리뷰어',
  'Name cannot be empty.': '이름은 비워 둘 수 없습니다.',
  "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.":
    '이 서브에이전트의 동작을 정의하는 시스템 프롬프트를 작성하세요. 자세히 작성할수록 결과가 좋습니다.',
  'e.g., You are an expert code reviewer...':
    '예: 당신은 전문 코드 리뷰어입니다...',
  'System prompt cannot be empty.': '시스템 프롬프트는 비워 둘 수 없습니다.',
  'Describe when and how this subagent should be used.':
    '이 서브에이전트를 언제 어떻게 사용할지 설명하세요.',
  'e.g., Reviews code for best practices and potential bugs.':
    '예: 모범 사례와 잠재적 버그를 기준으로 코드를 검토합니다.',
  'Description cannot be empty.': '설명은 비워 둘 수 없습니다.',
  'Failed to launch editor: {{error}}':
    '편집기를 실행하지 못했습니다: {{error}}',
  'Failed to save and edit subagent: {{error}}':
    '서브에이전트를 저장하고 편집하지 못했습니다: {{error}}',
  'Manage Extensions': '확장 기능 관리',
  'Extension Details': '확장 기능 세부 정보',
  'View Extension': '확장 기능 보기',
  'Update Extension': '확장 기능 업데이트',
  'Disable Extension': '확장 기능 비활성화',
  'Enable Extension': '확장 기능 활성화',
  'Uninstall Extension': '확장 기능 제거',
  'Select Scope': '범위 선택',
  'User Scope': '사용자 범위',
  'Workspace Scope': '워크스페이스 범위',
  'No extensions found.': '확장 기능을 찾을 수 없습니다.',
  'Updating...': '업데이트 중...',
  Unknown: '알 수 없음',
  Error: '오류',
  'Stopped because': '중지 이유',
  'Version:': '버전:',
  'Status:': '상태:',
  'Key:': '키:',
  'Mute:': '음소거:',
  'Health:': '건강 상태:',
  'Are you sure you want to uninstall extension "{{name}}"?':
    '확장 기능 "{{name}}"을(를) 제거하시겠습니까?',
  'This action cannot be undone.': '이 작업은 되돌릴 수 없습니다.',
  'Extension "{{name}}" updated successfully.':
    '확장 기능 "{{name}}"을(를) 업데이트했습니다.',
  'Name:': '이름:',
  'MCP Servers:': 'MCP 서버:',
  'Settings:': '설정:',
  active: '활성',
  disabled: '비활성화됨',
  enabled: '활성화됨',
  'disabled (bare mode)': '비활성화됨(베어 모드)',
  'disabled (safe mode)': '비활성화됨(안전 모드)',
  'disabled (disableAllHooks)': '비활성화됨(disableAllHooks)',
  'disabled (not approved)': '비활성화됨(승인되지 않음)',
  'disabled (rejected)': '비활성화됨(거부됨)',
  'disabled (folder not trusted)': '비활성화됨(폴더가 신뢰되지 않음)',
  'disabled (persistently disabled in settings)':
    '비활성화됨(설정에서 계속 비활성화됨)',
  'disabled (turned off for this session)': '비활성화됨(이 세션에서 꺼짐)',
  'disabled (auto-muted after repeated failures)':
    '비활성화됨(반복 실패 후 자동 음소거)',
  'View Details': '세부 정보 보기',
  'Update failed:': '업데이트 실패:',
  'Updating {{name}}...': '{{name}} 업데이트 중...',
  'Update complete!': '업데이트가 완료되었습니다!',
  'User (global)': '사용자(전역)',
  'Workspace (project-specific)': '워크스페이스(프로젝트별)',
  'Disable "{{name}}" - Select Scope': '"{{name}}" 비활성화 - 범위 선택',
  'Enable "{{name}}" - Select Scope': '"{{name}}" 활성화 - 범위 선택',
  'No extension selected': '선택된 확장 기능이 없습니다',
  '{{count}} extensions installed': '확장 기능 {{count}}개 설치됨',
  "Use '/extensions install' to install your first extension.":
    "첫 확장 기능을 설치하려면 '/extensions install'을 사용하세요.",
  'up to date': '최신',
  'update available': '업데이트 있음',
  'checking...': '확인 중...',
  'not updatable': '업데이트 불가',
  error: '오류',
  'View and edit Qwen Code settings': 'Qwen Code 설정 보기 및 편집',
  Settings: '설정',
  'To see changes, Qwen Code must be restarted. Press r to exit and apply changes now.':
    '변경 사항을 보려면 Qwen Code를 다시 시작해야 합니다. r을 눌러 종료하고 지금 변경 사항을 적용하세요.',
  'Tool Mode': '도구 모드',
  'Call tools directly, run each exec in a fresh JavaScript sandbox, or keep JavaScript bindings across exec calls in the main session. Safe and bare modes use direct tools.':
    '도구를 직접 호출하거나, 각 exec를 새 JavaScript 샌드박스에서 실행하거나, 메인 세션의 exec 호출 간에 JavaScript 바인딩을 유지합니다. 안전 모드와 베어 모드는 직접 도구를 사용합니다.',
  Direct: '직접',
  'Code Mode': '코드 모드',
  'Persistent REPL': '지속 REPL',
  'Mods (Experimental)': 'Mods(실험적)',
  'Enable experimental Mods from enabled extensions in trusted local terminal, headless and ACP sessions. Restart required.':
    '신뢰할 수 있는 로컬 터미널, 헤드리스 및 ACP 세션에서 활성화된 확장 기능의 실험적 Mods를 사용합니다. 다시 시작해야 합니다.',
  'Vim Mode': 'Vim 모드',
  'Attribution: commit': '기여 표시: 커밋',
  'Terminal Bell Notification': '터미널 벨 알림',
  'Enable Usage Statistics': '사용 통계 활성화',
  Theme: '테마',
  'Preferred Editor': '기본 편집기',
  'Auto-connect to IDE': 'IDE에 자동 연결',
  'Debug Keystroke Logging': '키 입력 디버그 로깅',
  'Language: UI': '언어: UI',
  'Language: Model': '언어: 모델',
  'Language: Display Translation': '언어: 표시 번역',
  'Output Format': '출력 형식',
  'Hide Window Title': '창 제목 숨기기',
  'Show Status in Title': '제목에 상태 표시',
  'Hide Tips': '팁 숨기기',
  'Show Tool Call Arguments': '도구 호출 인수 표시',
  'Show Line Numbers in Code': '코드에 줄 번호 표시',
  'Show Citations': '인용 표시',
  'Custom Witty Phrases': '사용자 지정 재치 문구',
  'Show Welcome Back Dialog': '다시 오신 것을 환영합니다 대화 상자 표시',
  'Enable User Feedback': '사용자 피드백 활성화',
  'How is Qwen doing this session? (optional)':
    '이번 세션에서 Qwen은 어땠나요? (선택 사항)',
  Bad: '나쁨',
  Fine: '보통',
  Good: '좋음',
  Dismiss: '닫기',
  'Screen Reader Mode': '화면 읽기 프로그램 모드',
  'Max Session Turns': '최대 세션 턴 수',
  'Skip Next Speaker Check': '다음 발화자 확인 건너뛰기',
  'Skip Startup Context': '시작 컨텍스트 건너뛰기',
  'Enable OpenAI Logging': 'OpenAI 로깅 활성화',
  'OpenAI Logging Directory': 'OpenAI 로깅 디렉터리',
  Timeout: '시간 제한',
  'Max Retries': '최대 재시도 횟수',
  'Load Memory From Include Directories': 'Include 디렉터리에서 메모리 로드',
  'Respect .gitignore': '.gitignore 준수',
  'Respect .qwenignore': '.qwenignore 준수',
  'Enable Recursive File Search': '재귀 파일 검색 활성화',
  'Interactive Shell (PTY)': '대화형 셸 (PTY)',
  'Show Color': '색상 표시',
  'Auto Accept': '자동 수락',
  'Use Ripgrep': 'Ripgrep 사용',
  'Use Builtin Ripgrep': '내장 Ripgrep 사용',
  'Tool Output Truncation Threshold': '도구 출력 자르기 임계값',
  'Tool Output Truncation Lines': '도구 출력 자르기 줄 수',
  'Folder Trust': '폴더 신뢰',
  'Tool Schema Compliance': '도구 스키마 준수',
  Unset: '설정 안 함',
  'Auto (detect from system)': '자동(시스템에서 감지)',
  'Auto (follow user input)': '자동(사용자 입력 따름)',
  'Auto (detect terminal theme)': '자동(터미널 테마 감지)',
  Auto: '자동',
  Text: '텍스트',
  JSON: 'JSON',
  Plan: '계획',
  'Ask permissions': '권한 확인',
  'Auto Edit': '자동 편집',
  YOLO: 'YOLO',
  'toggle vim mode on/off': 'Vim 모드 켜기/끄기 전환',
  'Show usage statistics dashboard.': '사용 통계 대시보드를 표시합니다.',
  'Show model-specific usage statistics.': '모델별 사용 통계를 표시합니다.',
  'Show tool-specific usage statistics.': '도구별 사용 통계를 표시합니다.',
  'Show skill-specific usage statistics.': '스킬별 사용 통계를 표시합니다.',
  'Show daily token usage statistics.': '일별 토큰 사용 통계를 표시합니다.',
  'Show monthly token usage statistics.': '월별 토큰 사용 통계를 표시합니다.',
  'Export token usage statistics to CSV or JSON.':
    '토큰 사용 통계를 CSV 또는 JSON으로 내보냅니다.',
  'No usage data.': '사용 데이터가 없습니다.',
  '{{label}}: {{tokens}} tokens ({{requests}} requests)':
    '{{label}}: {{tokens}} 토큰 ({{requests}} 요청)',
  'Daily token usage for {{value}}': '{{value}}의 일별 토큰 사용량',
  'Monthly token usage for {{value}}': '{{value}}의 월별 토큰 사용량',
  'Total: {{tokens}} tokens': '합계: {{tokens}} 토큰',
  'Requests: {{requests}}': '요청: {{requests}}',
  'Breakdown:': '내역:',
  'Input: {{tokens}}': '입력: {{tokens}}',
  'Output: {{tokens}}': '출력: {{tokens}}',
  'Cached (included in Input): {{tokens}}': '캐시(입력에 포함): {{tokens}}',
  'Thoughts: {{tokens}}': '사고: {{tokens}}',
  'By model:': '모델별:',
  'By auth type:': '인증 유형별:',
  'By model/auth type:': '모델/인증 유형별:',
  'By source:': '소스별:',
  'Failed to load token usage stats: {{error}}':
    '토큰 사용 통계를 불러오지 못했습니다: {{error}}',
  'Expected --format csv or --format json.':
    '--format csv 또는 --format json이 필요합니다.',
  'Expected a file path after --output.':
    '--output 뒤에 파일 경로가 필요합니다.',
  'Unexpected argument: {{argument}}': '예기치 않은 인수: {{argument}}',
  'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]':
    '사용법: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
  'Token usage export path must be within the project working directory.':
    '토큰 사용량 내보내기 경로는 프로젝트 작업 디렉터리 안에 있어야 합니다.',
  'Export target does not exist: {{path}}':
    '내보내기 대상이 존재하지 않습니다: {{path}}',
  'Cannot resolve export path within the working directory.':
    '작업 디렉터리 안에서 내보내기 경로를 확인할 수 없습니다.',
  'Could not create a temporary export file.':
    '임시 내보내기 파일을 만들 수 없습니다.',
  'Token usage exported to {{format}}: {{path}}':
    '토큰 사용량을 {{format}}(으)로 내보냈습니다: {{path}}',
  'Failed to export token usage stats: {{error}}':
    '토큰 사용 통계를 내보내지 못했습니다: {{error}}',
  'Unclosed quote in arguments.': '인수에 닫히지 않은 따옴표가 있습니다.',
  'Note: generation timing (TTFT/TPS) belongs to generation metrics.':
    '참고: 생성 시간(TTFT/TPS)은 생성 메트릭에 속합니다.',
  'exit the cli': 'CLI 종료',
  'Manage workspace directories': '워크스페이스 디렉터리 관리',
  'Add directories to the workspace. Use comma to separate multiple paths':
    '워크스페이스에 디렉터리를 추가합니다. 여러 경로는 쉼표로 구분하세요',
  'Show all directories in the workspace': '워크스페이스의 모든 디렉터리 표시',
  'set external editor preference': '외부 편집기 기본값 설정',
  'Select Editor': '편집기 선택',
  'Editor Preference': '편집기 기본값',
  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.':
    '현재 지원되는 편집기입니다. 일부 편집기는 샌드박스 모드에서 사용할 수 없습니다.',
  'Your preferred editor is:': '기본 편집기:',
  'Manage extensions': '확장 기능 관리',
  'Manage installed extensions': '설치된 확장 기능 관리',
  'Disable an extension': '확장 기능 비활성화',
  'Enable an extension': '확장 기능 활성화',
  'Install an extension from a git repo or local path':
    'git 저장소 또는 로컬 경로에서 확장 기능 설치',
  'Uninstall an extension': '확장 기능 제거',
  'No extensions installed.': '설치된 확장 기능이 없습니다.',
  'Extension "{{name}}" not found.':
    '확장 기능 "{{name}}"을(를) 찾을 수 없습니다.',
  'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).':
    '확장 기능을 설치할 범위: "user"(전역, 기본값) 또는 "project"(현재 워크스페이스만).',
  'Extension "{{name}}" installed successfully and enabled for the current workspace.':
    '확장 기능 "{{name}}"을(를) 설치했고 현재 워크스페이스에서 활성화했습니다.',
  'Marketplace "{{name}}" not found.':
    '마켓플레이스 "{{name}}"을(를) 찾을 수 없습니다.',
  'No marketplace sources added yet.':
    '아직 추가된 마켓플레이스 소스가 없습니다.',
  'No marketplaces added yet.': '아직 추가된 마켓플레이스가 없습니다.',
  'Adds a marketplace source (Claude format).':
    '마켓플레이스 소스를 추가합니다(Claude 형식).',
  'The marketplace source to add: owner/repo (GitHub), a git or https URL, or a local path.':
    '추가할 마켓플레이스 소스: owner/repo(GitHub), git 또는 https URL, 또는 로컬 경로.',
  'Removes a marketplace source.': '마켓플레이스 소스를 제거합니다.',
  'The name of the marketplace to remove.': '제거할 마켓플레이스 이름입니다.',
  'Lists configured marketplace sources.':
    '구성된 마켓플레이스 소스를 나열합니다.',
  'Re-fetches a marketplace source and its plugin listing.':
    '마켓플레이스 소스와 플러그인 목록을 다시 가져옵니다.',
  'The name of the marketplace to update.':
    '업데이트할 마켓플레이스 이름입니다.',
  'Manage marketplace sources for discovering extensions.':
    '확장 기능을 찾기 위한 마켓플레이스 소스를 관리합니다.',
  'You need at least one command before continuing.':
    '계속하려면 명령이 하나 이상 필요합니다.',
  'No extensions to update.': '업데이트할 확장 기능이 없습니다.',
  'Usage: /extensions install <source>': '사용법: /extensions install <source>',
  'Installing extension from "{{source}}"...':
    '"{{source}}"에서 확장 기능을 설치하는 중...',
  'Extension "{{name}}" installed successfully.':
    '확장 기능 "{{name}}"을(를) 설치했습니다.',
  'Failed to install extension from "{{source}}": {{error}}':
    '"{{source}}"에서 확장 기능을 설치하지 못했습니다: {{error}}',
  'Do you want to continue? [Y/n]: ': '계속하시겠습니까? [Y/n]: ',
  'Do you want to continue?': '계속하시겠습니까?',
  'Installing extension "{{name}}".': '확장 기능 "{{name}}"을(를) 설치합니다.',
  '**Extensions may introduce unexpected behavior. Ensure you have investigated the extension source and trust the author.**':
    '**확장 기능은 예기치 않은 동작을 일으킬 수 있습니다. 확장 기능 소스를 확인하고 작성자를 신뢰하는지 확인하세요.**',
  'This extension will run the following MCP servers:':
    '이 확장 기능은 다음 MCP 서버를 실행합니다:',
  local: '로컬',
  remote: '원격',
  'This extension will add the following commands: {{commands}}.':
    '이 확장 기능은 다음 명령을 추가합니다: {{commands}}.',
  'This extension will append info to your QWEN.md context using {{fileName}}':
    '이 확장 기능은 {{fileName}}을(를) 사용해 QWEN.md 컨텍스트에 정보를 추가합니다',
  'This extension will install the following skills:':
    '이 확장 기능은 다음 스킬을 설치합니다:',
  'This extension will install the following subagents:':
    '이 확장 기능은 다음 서브에이전트를 설치합니다:',
  'This extension will install the following workflows (JavaScript scripts that can start subagents):':
    '이 확장 기능은 다음 워크플로를 설치합니다(서브에이전트를 시작할 수 있는 JavaScript 스크립트):',
  'These workflow scripts changed since the installed version: {{names}}.':
    '설치된 버전 이후 다음 워크플로 스크립트가 변경되었습니다: {{names}}.',
  'Installation cancelled for "{{name}}".': '"{{name}}" 설치를 취소했습니다.',
  'You are installing an extension from {{originSource}}. Some features may not work perfectly with Qwen Code.':
    '{{originSource}}에서 확장 기능을 설치합니다. 일부 기능은 Qwen Code에서 완전히 동작하지 않을 수 있습니다.',
  '--ref and --auto-update are not applicable for marketplace extensions.':
    '--ref와 --auto-update는 마켓플레이스 확장 기능에 적용되지 않습니다.',
  'Extension "{{name}}" installed successfully and enabled.':
    '확장 기능 "{{name}}"을(를) 설치하고 활성화했습니다.',
  'The github URL, local path, or marketplace source (marketplace-url:plugin-name) of the extension to install.':
    '설치할 확장 기능의 GitHub URL, 로컬 경로 또는 마켓플레이스 소스(marketplace-url:plugin-name)입니다.',
  'The git ref to install from.': '설치할 git ref입니다.',
  '--registry is only applicable for npm extensions.':
    '--registry는 npm 확장 기능에만 적용됩니다.',
  'Custom npm registry URL (only for npm extensions).':
    '사용자 지정 npm 레지스트리 URL(npm 확장 기능만 해당).',
  '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).':
    '--ref는 npm 확장 기능에 적용되지 않습니다. 대신 @version 접미사를 사용하세요(예: @scope/package@1.2.0).',
  'Installs an extension from a git repository URL, local path, scoped npm package (@scope/name), or claude marketplace (marketplace-url:plugin-name).':
    'git 저장소 URL, 로컬 경로, 범위가 지정된 npm 패키지(@scope/name) 또는 Claude 마켓플레이스(marketplace-url:plugin-name)에서 확장 기능을 설치합니다.',
  Description: '설명',
  'Delete Session': '세션 삭제',
  'Enable auto-update for this extension.':
    '이 확장 기능의 자동 업데이트를 활성화합니다.',
  'Enable pre-release versions for this extension.':
    '이 확장 기능의 사전 릴리스 버전을 활성화합니다.',
  'Acknowledge the security risks of installing an extension and skip the confirmation prompt.':
    '확장 기능 설치의 보안 위험을 확인하고 확인 프롬프트를 건너뜁니다.',
  'The source argument must be provided.': 'source 인수를 제공해야 합니다.',
  'Extension "{{name}}" successfully uninstalled.':
    '확장 기능 "{{name}}"을(를) 제거했습니다.',
  'Uninstalls an extension.': '확장 기능을 제거합니다.',
  'The name or source path of the extension to uninstall.':
    '제거할 확장 기능의 이름 또는 소스 경로입니다.',
  'Please include the name of the extension to uninstall as a positional argument.':
    '제거할 확장 기능 이름을 위치 인수로 지정하세요.',
  'Enables an extension.': '확장 기능을 활성화합니다.',
  'The name of the extension to enable.': '활성화할 확장 기능의 이름입니다.',
  'The scope to enable the extension in. If not set, will be enabled in all scopes.':
    '확장 기능을 활성화할 범위입니다. 지정하지 않으면 모든 범위에서 활성화합니다.',
  'Extension "{{name}}" successfully enabled for scope "{{scope}}".':
    '확장 기능 "{{name}}"을(를) 범위 "{{scope}}"에서 활성화했습니다.',
  'Extension "{{name}}" successfully enabled in all scopes.':
    '모든 범위에서 확장 기능 "{{name}}"을(를) 활성화했습니다.',
  'Invalid scope: {{scope}}. Please use one of {{scopes}}.':
    '잘못된 범위입니다: {{scope}}. {{scopes}} 중 하나를 사용하세요.',
  'Disables an extension.': '확장 기능을 비활성화합니다.',
  'The name of the extension to disable.': '비활성화할 확장 기능의 이름입니다.',
  'The scope to disable the extension in.':
    '확장 기능을 비활성화할 범위입니다.',
  'Extension "{{name}}" successfully disabled for scope "{{scope}}".':
    '확장 기능 "{{name}}"을(를) 범위 "{{scope}}"에서 비활성화했습니다.',
  'Extension "{{name}}" successfully updated: {{oldVersion}} → {{newVersion}}.':
    '확장 기능 "{{name}}"을(를) 업데이트했습니다: {{oldVersion}} → {{newVersion}}.',
  'Unable to install extension "{{name}}" due to missing install metadata':
    '설치 메타데이터가 없어 확장 기능 "{{name}}"을(를) 설치할 수 없습니다',
  'Extension "{{name}}" is already up to date.':
    '확장 기능 "{{name}}"은(는) 이미 최신입니다.',
  'Updates all extensions or a named extension to the latest version.':
    '모든 확장 기능 또는 지정한 확장 기능을 최신 버전으로 업데이트합니다.',
  'Update all extensions.': '모든 확장 기능을 업데이트합니다.',
  'The name of the extension to update.': '업데이트할 확장 기능의 이름입니다.',
  'Either an extension name or --all must be provided':
    '확장 기능 이름 또는 --all을 제공해야 합니다',
  'List installed extensions': '설치된 확장 기능 나열',
  'Lists installed extensions.': '설치된 확장 기능을 나열합니다.',
  'Path:': '경로:',
  'Source:': '소스:',
  'Type:': '유형:',
  'Ref:': '참조:',
  'Release tag:': '릴리스 태그:',
  'Enabled (User):': '활성화(사용자):',
  'Enabled (Workspace):': '활성화(워크스페이스):',
  'Workspaces:': '워크스페이스:',
  'Include versioned extensions bound only to other workspaces.':
    '다른 워크스페이스에만 연결된 버전 지정 확장 기능도 포함합니다.',
  'No extensions active in this workspace. Use --all to see all installed versions.':
    '이 워크스페이스에서 활성화된 확장 기능이 없습니다. 설치된 모든 버전을 보려면 --all을 사용하세요.',
  'Removes unreferenced versioned extensions.':
    '참조되지 않은 버전 지정 확장 기능을 제거합니다.',
  'Checks the Mod in a local extension and lists what runs in Qwen Code.':
    '로컬 확장의 Mod를 검사하고 Qwen Code에서 실행되는 항목을 나열합니다.',
  'The directory of the extension.': '확장의 디렉터리입니다.',
  'Show what would be pruned without modifying disk or store state.':
    '디스크나 저장소 상태를 변경하지 않고 정리될 항목을 표시합니다.',
  'Drop version bindings whose workspace directory no longer exists on disk before pruning.':
    '정리하기 전에 디스크에 더 이상 없는 워크스페이스 디렉터리의 버전 연결을 해제합니다.',
  'No unused extension versions to prune.':
    '정리할 사용되지 않는 확장 기능 버전이 없습니다.',
  'Would prune {{count}} stale workspace reference(s).':
    '오래된 워크스페이스 참조 {{count}}개를 정리합니다.',
  'Pruned {{count}} stale workspace reference(s).':
    '오래된 워크스페이스 참조 {{count}}개를 정리했습니다.',
  'Would prune {{name}} ({{slot}}) at {{directory}}':
    '{{name}} ({{slot}})을(를) {{directory}}에서 정리합니다',
  'Pruned {{name}} ({{slot}}) at {{directory}}':
    '{{name}} ({{slot}})을(를) {{directory}}에서 정리했습니다',
  'Version slot shown by extensions list --all, or "primary" for the global install.':
    'extensions list --all에 표시되는 버전 슬롯, 또는 전역 설치의 "primary"입니다.',
  'Extension "{{name}}" matching slot "{{slot}}" not found.':
    '슬롯 "{{slot}}"과(와) 일치하는 확장 기능 "{{name}}"을(를) 찾을 수 없습니다.',
  'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.':
    '"{{name}}" 및 슬롯 "{{slot}}"과(와) 일치하는 확장 기능이 여러 개 있습니다. 확장 기능 이름을 사용하세요.',
  'Install a new version of "{{name}}" with --scope workspace to switch this workspace to it.':
    '이 워크스페이스를 전환하려면 --scope workspace로 "{{name}}"의 새 버전을 설치하세요.',
  'Context files:': '컨텍스트 파일:',
  'Skills:': '스킬:',
  'Agents:': '에이전트:',
  'Workflows:': '워크플로:',
  'MCP servers:': 'MCP 서버:',
  'Link extension failed to install.': '링크 확장 기능을 설치하지 못했습니다.',
  'Extension "{{name}}" linked successfully and enabled.':
    '확장 기능 "{{name}}"을(를) 성공적으로 연결하고 활성화했습니다.',
  'Links an extension from a local path. Updates made to the local path will always be reflected.':
    '로컬 경로에서 확장 기능을 연결합니다. 로컬 경로의 변경 사항은 항상 반영됩니다.',
  'The name of the extension to link.': '연결할 확장 기능의 이름입니다.',
  'Set a specific setting for an extension.':
    '확장 기능의 특정 설정을 지정합니다.',
  'Name of the extension to configure.': '구성할 확장 기능의 이름입니다.',
  'The setting to configure (name or env var).':
    '구성할 설정(이름 또는 환경 변수)입니다.',
  'The scope to set the setting in.': '설정을 적용할 범위입니다.',
  'List all settings for an extension.': '확장 기능의 모든 설정을 나열합니다.',
  'Name of the extension.': '확장 기능의 이름입니다.',
  'Extension "{{name}}" has no settings to configure.':
    '확장 기능 "{{name}}"에 구성할 설정이 없습니다.',
  'Settings for "{{name}}":': '"{{name}}" 설정:',
  '(workspace)': '(워크스페이스)',
  '(workspace default)': '(워크스페이스 기본값)',
  '(user)': '(사용자)',
  '[not set]': '[설정되지 않음]',
  '[value stored in keychain]': '[값이 키체인에 저장됨]',
  'Value:': '값:',
  'Manage extension settings': '확장 기능 설정 관리',
  'Manage extension settings.': '확장 기능 설정을 관리합니다.',
  'You need to specify a command (set or list).':
    '명령(set 또는 list)을 지정해야 합니다.',
  'No plugins available in this marketplace.':
    '이 마켓플레이스에서 사용할 수 있는 플러그인이 없습니다.',
  'Select a plugin to install from marketplace "{{name}}":':
    '마켓플레이스 "{{name}}"에서 설치할 플러그인을 선택하세요:',
  'Plugin selection cancelled.': '플러그인 선택을 취소했습니다.',
  'Select a plugin from "{{name}}"': '"{{name}}"에서 플러그인 선택',
  'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel':
    '↑↓ 또는 j/k로 이동, Enter로 선택, Escape로 취소',
  '{{count}} more above': '위에 {{count}}개 더 있음',
  '{{count}} more below': '아래에 {{count}}개 더 있음',
  'manage IDE integration': 'IDE 연동 관리',
  'check status of IDE integration': 'IDE 연동 상태 확인',
  'install required IDE companion for {{ideName}}':
    '{{ideName}}에 필요한 IDE 컴패니언 설치',
  'enable IDE integration': 'IDE 연동 활성화',
  'disable IDE integration': 'IDE 연동 비활성화',
  'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.':
    '현재 환경에서는 IDE 연동을 지원하지 않습니다. 이 기능을 사용하려면 지원되는 IDE인 VS Code 또는 VS Code 포크에서 Qwen Code를 실행하세요.',
  'Set up GitHub Actions': 'GitHub Actions 설정',
  'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)':
    '여러 줄 입력용 터미널 키 바인딩 구성(VS Code, Cursor, Windsurf, Trae)',
  'Please restart your terminal for the changes to take effect.':
    '변경 사항을 적용하려면 터미널을 다시 시작하세요.',
  'Failed to configure terminal: {{error}}':
    '터미널을 구성하지 못했습니다: {{error}}',
  'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.':
    'Windows에서 {{terminalName}} 구성 경로를 확인할 수 없습니다. APPDATA 환경 변수가 설정되어 있지 않습니다.',
  '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.':
    '{{terminalName}} keybindings.json이 있지만 유효한 JSON 배열이 아닙니다. 파일을 수동으로 수정하거나 삭제하여 자동 구성을 허용하세요.',
  'File: {{file}}': '파일: {{file}}',
  'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.':
    '{{terminalName}} keybindings.json을 구문 분석하지 못했습니다. 파일에 잘못된 JSON이 있습니다. 파일을 수동으로 수정하거나 삭제하여 자동 구성을 허용하세요.',
  'Error: {{error}}': '오류: {{error}}',
  'Shift+Enter binding already exists': 'Shift+Enter 바인딩이 이미 있습니다',
  'Ctrl+Enter binding already exists': 'Ctrl+Enter 바인딩이 이미 있습니다',
  'Existing keybindings detected. Will not modify to avoid conflicts.':
    '기존 키 바인딩이 감지되었습니다. 충돌을 피하기 위해 수정하지 않습니다.',
  'Please check and modify manually if needed: {{file}}':
    '필요하면 수동으로 확인하고 수정하세요: {{file}}',
  'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.':
    '{{terminalName}}에 Shift+Enter 및 Ctrl+Enter 키 바인딩을 추가했습니다.',
  'Modified: {{file}}': '수정됨: {{file}}',
  '{{terminalName}} keybindings already configured.':
    '{{terminalName}} 키 바인딩이 이미 구성되어 있습니다.',
  'Failed to configure {{terminalName}}.':
    '{{terminalName}}을(를) 구성하지 못했습니다.',
  'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).':
    '터미널이 여러 줄 입력(Shift+Enter 및 Ctrl+Enter)에 최적화되어 이미 구성되어 있습니다.',
  'Manage Qwen Code hooks': 'Qwen Code 훅 관리',
  'List all configured hooks': '구성된 모든 훅 나열',
  'No hooks were loaded.': '로드된 훅이 없습니다.',
  'skipped (invalid args)': '건너뜀(잘못된 인수)',
  Hooks: '훅',
  'A hook stopped the turn: {{reason}}':
    '훅이 이 턴을 중지했습니다: {{reason}}',
  'Loading hooks...': '훅을 불러오는 중...',
  'Error loading hooks:': '훅을 불러오는 중 오류:',
  'Press Escape to close': '닫으려면 Escape를 누르세요',
  'Press Escape, Ctrl+C, or Ctrl+D to cancel':
    '취소하려면 Escape, Ctrl+C 또는 Ctrl+D를 누르세요',
  'Press Space, Enter, or Escape to dismiss':
    '닫으려면 Space, Enter 또는 Escape를 누르세요',
  'No hook selected': '선택된 훅 없음',
  'No hook events found.': '훅 이벤트를 찾을 수 없습니다.',
  '{{count}} hook configured': '훅 {{count}}개 구성됨',
  '{{count}} hooks configured': '훅 {{count}}개 구성됨',
  'Reopen this menu to reload hook definitions.':
    '훅 정의를 다시 불러오려면 이 메뉴를 다시 여세요.',
  'Hook controls and HTTP security settings require a restart.':
    '훅 제어 및 HTTP 보안 설정을 적용하려면 다시 시작해야 합니다.',
  'Failed to reload hook definitions: {{error}}':
    '훅 정의를 다시 불러오지 못했습니다: {{error}}',
  'Enter to select · Esc to cancel': 'Enter로 선택 · Esc로 취소',
  'Exit codes:': '종료 코드:',
  'Configured hooks:': '구성된 훅:',
  'No hooks configured for this event.': '이 이벤트에 구성된 훅이 없습니다.',
  'To add hooks, edit settings.json directly or ask Qwen.':
    '훅을 추가하려면 settings.json을 직접 편집하거나 Qwen에게 요청하세요.',
  'Enter to select · Esc to go back': 'Enter로 선택 · Esc로 뒤로',
  'Hook details': '훅 세부 정보',
  'Event:': '이벤트:',
  'Extension:': '확장 기능:',
  'Desc:': '설명:',
  'No hook config selected': '선택된 훅 구성 없음',
  'To modify or remove this hook, edit settings.json directly or ask Qwen to help.':
    '이 훅을 수정하거나 제거하려면 settings.json을 직접 편집하거나 Qwen에게 도움을 요청하세요.',
  'Safe mode is on, so no hooks run in this session.':
    '안전 모드가 켜져 있어 이 세션에서는 훅이 실행되지 않습니다.',
  'Bare mode is on, so no hooks run in this session.':
    '베어 모드가 켜져 있어 이 세션에서는 훅이 실행되지 않습니다.',
  'All hooks are disabled by the disableAllHooks setting.':
    'disableAllHooks 설정으로 모든 훅이 비활성화되어 있습니다.',
  'Timeout:': '시간 제한:',
  'Status message:': '상태 메시지:',
  'Condition:': '조건:',
  'Options:': '옵션:',
  'Skill:': '스킬:',
  'runs in background': '백그라운드에서 실행',
  'runs once': '한 번 실행',
  sequential: '순차',
  'Hook Configuration - Disabled': '훅 구성 - 비활성화됨',
  'All hooks are currently disabled. You have {{count}} that are not running.':
    '현재 모든 훅이 비활성화되어 있습니다. 실행되지 않는 훅이 {{count}}개 있습니다.',
  '{{count}} configured hook': '구성된 훅 {{count}}개',
  '{{count}} configured hooks': '구성된 훅 {{count}}개',
  'When hooks are disabled:': '훅이 비활성화된 경우:',
  'No hook commands will execute': '훅 명령이 실행되지 않습니다',
  'StatusLine will not be displayed': 'StatusLine이 표시되지 않습니다',
  'Tool operations will proceed without hook validation':
    '도구 작업이 훅 검증 없이 진행됩니다',
  'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.':
    '훅을 다시 활성화하려면 settings.json에서 "disableAllHooks"를 제거하거나 Qwen Code에 요청하세요.',
  Project: '프로젝트',
  User: '사용자',
  Skill: '스킬',
  System: '시스템',
  Extension: '확장 기능',
  'Local Settings': '로컬 설정',
  'User Settings': '사용자 설정',
  'System Settings': '시스템 설정',
  Extensions: '확장 기능',
  'Session (temporary)': '세션(임시)',
  'Before tool execution': '도구 실행 전',
  'After tool execution': '도구 실행 후',
  'After tool execution fails': '도구 실행 실패 후',
  'When notifications are sent': '알림이 전송될 때',
  'When the user submits a prompt': '사용자가 프롬프트를 제출할 때',
  'When a slash command expands into a prompt':
    '슬래시 명령이 프롬프트로 확장될 때',
  'When a new session is started': '새 세션이 시작될 때',
  'Right before Qwen Code concludes its response':
    'Qwen Code가 응답을 마치기 직전',
  'When a subagent (Agent tool call) is started':
    '서브에이전트(Agent 도구 호출)가 시작될 때',
  'Right before a subagent concludes its response':
    '서브에이전트가 응답을 마치기 직전',
  'Before conversation compaction': '대화 압축 전',
  'When a session is ending': '세션이 종료될 때',
  'When a permission dialog is displayed': '권한 대화 상자가 표시될 때',
  'When a new todo item is created': '새 할 일 항목이 생성될 때',
  'When a todo item is marked as completed': '할 일 항목이 완료로 표시될 때',
  'Input to command is JSON of tool call arguments.':
    '명령 입력은 도구 호출 인수의 JSON입니다.',
  'Input to command is JSON with fields "inputs" (tool call arguments) and "response" (tool call response).':
    '명령 입력은 "inputs"(도구 호출 인수) 및 "response"(도구 호출 응답) 필드가 있는 JSON입니다.',
  'Input to command is JSON with tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, and is_timeout.':
    '명령 입력은 tool_name, tool_input, tool_use_id, error, error_type, is_interrupt, is_timeout이 있는 JSON입니다.',
  'Input to command is JSON with notification message and type.':
    '명령 입력은 알림 메시지와 유형이 있는 JSON입니다.',
  'Input to command is JSON with "prompt" (the current model-bound prompt) and optional "submitted_prompt" (the text projection captured at a supported submission boundary).':
    '명령 입력은 "prompt"(현재 모델로 전달되는 프롬프트)와 선택적 "submitted_prompt"(지원되는 제출 경계에서 캡처된 텍스트 투영)가 있는 JSON입니다.',
  'Input to command is JSON with command_name, command_args, and expanded prompt text.':
    '명령 입력은 command_name, command_args 및 확장된 프롬프트 텍스트가 있는 JSON입니다.',
  'Input to command is JSON with session start source.':
    '명령 입력은 세션 시작 소스가 있는 JSON입니다.',
  'Input to command is JSON with session end reason.':
    '명령 입력은 세션 종료 이유가 있는 JSON입니다.',
  'Input to command is JSON with agent_id and agent_type.':
    '명령 입력은 agent_id 및 agent_type이 있는 JSON입니다.',
  'Input to command is JSON with agent_id, agent_type, and agent_transcript_path.':
    '명령 입력은 agent_id, agent_type 및 agent_transcript_path가 있는 JSON입니다.',
  'Input to command is JSON with compaction details.':
    '명령 입력은 압축 세부 정보가 있는 JSON입니다.',
  'Input to command is JSON with tool_name, tool_input, and tool_use_id. Output JSON with hookSpecificOutput containing decision to allow or deny.':
    '명령 입력은 tool_name, tool_input 및 tool_use_id가 있는 JSON입니다. 허용 또는 거부 결정이 포함된 hookSpecificOutput이 있는 JSON을 출력합니다.',
  'Input to command is JSON with todo_id, todo_content, todo_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    '명령 입력은 todo_id, todo_content, todo_status, all_todos 및 phase가 있는 JSON입니다. validation에서는 decision(allow/block/deny)과 reason이 있는 JSON을 출력합니다. postWrite에서는 block/deny가 무시됩니다.',
  'Input to command is JSON with todo_id, todo_content, previous_status, all_todos, and phase. In validation, output JSON with decision (allow/block/deny) and reason. In postWrite, block/deny is ignored.':
    '명령 입력은 todo_id, todo_content, previous_status, all_todos 및 phase가 있는 JSON입니다. validation에서는 decision(allow/block/deny)과 reason이 있는 JSON을 출력합니다. postWrite에서는 block/deny가 무시됩니다.',
  'stdout/stderr not shown': 'stdout/stderr를 표시하지 않음',
  'show stderr to model and continue conversation':
    'stderr를 모델에 표시하고 대화를 계속함',
  'show stderr to user only': 'stderr를 사용자에게만 표시',
  'stdout shown in transcript mode (ctrl+o)':
    '트랜스크립트 모드에서 stdout 표시(ctrl+o)',
  'show stderr to model immediately': 'stderr를 모델에 즉시 표시',
  'show stderr to user only but continue with tool call':
    'stderr를 사용자에게만 표시하고 도구 호출을 계속함',
  'block processing, erase original prompt, and show stderr to user only':
    '처리를 차단하고 원래 프롬프트를 지운 뒤 stderr를 사용자에게만 표시',
  'block expanded prompt submission and show stderr to user only':
    '확장된 프롬프트 제출을 차단하고 stderr를 사용자에게만 표시',
  'stdout shown to Qwen': 'stdout을 Qwen에 표시',
  'show stderr to user only (blocking errors ignored)':
    'stderr를 사용자에게만 표시(차단 오류는 무시)',
  'command completes successfully': '명령이 성공적으로 완료됨',
  'stdout shown to subagent': 'stdout을 서브에이전트에 표시',
  'show stderr to subagent and continue having it run':
    'stderr를 서브에이전트에 표시하고 실행을 계속함',
  'stdout appended as custom compact instructions':
    'stdout을 사용자 지정 압축 지침으로 추가',
  'block compaction': '압축 차단',
  'show stderr to user only but continue with compaction':
    'stderr를 사용자에게만 표시하고 압축을 계속함',
  'use hook decision if provided': '제공된 경우 훅 결정 사용',
  'allow todo creation': '할 일 생성 허용',
  'block todo creation and show reason to model':
    '할 일 생성을 차단하고 이유를 모델에 표시',
  'allow todo completion': '할 일 완료 허용',
  'block todo completion and show reason to model':
    '할 일 완료를 차단하고 이유를 모델에 표시',
  'Config not loaded.': '구성을 불러오지 않았습니다.',
  'Hooks are not enabled. Enable hooks in settings to use this feature.':
    '훅이 활성화되어 있지 않습니다. 이 기능을 사용하려면 설정에서 훅을 활성화하세요.',
  'Export current session message history to a file':
    '현재 세션 메시지 기록을 파일로 내보내기',
  'Export session to HTML format': '세션을 HTML 형식으로 내보내기',
  'Export session to JSON format': '세션을 JSON 형식으로 내보내기',
  'Export session to JSONL format (one message per line)':
    '세션을 JSONL 형식으로 내보내기(한 줄에 메시지 하나)',
  'Export session to markdown format': '세션을 Markdown 형식으로 내보내기',
  'generate personalized programming insights from your chat history':
    '채팅 기록에서 맞춤형 프로그래밍 인사이트 생성',
  'Resume a previous session': '이전 세션 재개',
  'Fork the current conversation into a new session':
    '현재 대화를 새 세션으로 포크',
  'Spawn a background agent that inherits the full conversation':
    '전체 대화를 이어받는 백그라운드 에이전트 시작',
  'Please provide a directive. Usage: /fork <directive>':
    '지시문을 입력하세요. 사용법: /fork <directive>',
  'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    '응답 또는 도구 호출이 진행 중일 때는 포크할 수 없습니다. 완료될 때까지 기다리거나 대기 중인 도구 호출을 해결하세요.',
  'Cannot fork before the first conversation turn.':
    '첫 대화 턴 이전에는 포크할 수 없습니다.',
  'The agent tool is unavailable; cannot fork.':
    '에이전트 도구를 사용할 수 없어 포크할 수 없습니다.',
  'Failed to launch fork: {{error}}': '포크를 시작하지 못했습니다: {{error}}',
  'the background agent could not be started.':
    '백그라운드 에이전트를 시작할 수 없습니다.',
  'User launched a background fork via /fork: {{directive}}':
    '사용자가 /fork로 백그라운드 포크를 시작했습니다: {{directive}}',
  'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.':
    '백그라운드 에이전트로 포크했습니다. 이 대화를 이어받아 차단 없이 실행됩니다. 백그라운드 작업 패널에서 추적할 수 있으며, 완료되면 결과를 보고합니다.',
  'Cannot branch while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.':
    '응답 또는 도구 호출이 진행 중일 때는 분기할 수 없습니다. 완료될 때까지 기다리거나 대기 중인 도구 호출을 해결하세요.',
  'No conversation to branch.': '분기할 대화가 없습니다.',
  'Restore a tool call. This will reset the conversation and file history to the state it was in when the tool call was suggested':
    '도구 호출을 복원합니다. 대화와 파일 기록이 해당 도구 호출이 제안된 시점의 상태로 되돌아갑니다',
  'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.':
    '터미널 유형을 감지하지 못했습니다. 지원되는 터미널: VS Code, Cursor, Windsurf, Trae.',
  'Terminal "{{terminal}}" is not supported yet.':
    '터미널 "{{terminal}}"은(는) 아직 지원되지 않습니다.',
  'Set history to collapse by default when resuming a session':
    '세션을 재개할 때 기록을 기본적으로 접도록 설정',
  'Set history to expand by default when resuming a session':
    '세션을 재개할 때 기록을 기본적으로 펼치도록 설정',
  'Expand the currently collapsed history transcript':
    '현재 접힌 기록 트랜스크립트 펼치기',
  'Control history display preferences and visibility':
    '기록 표시 기본 설정 및 표시 여부 제어',
  'History will be collapsed by default for future resumed sessions.':
    '앞으로 재개하는 세션에서 기록이 기본적으로 접힙니다.',
  'History will be expanded by default for future resumed sessions.':
    '앞으로 재개하는 세션에서 기록이 기본적으로 펼쳐집니다.',
  'History is already expanded in this session.':
    '이 세션에서는 기록이 이미 펼쳐져 있습니다.',
  'Usage: /history collapse-on-resume|expand-on-resume|expand-now':
    '사용법: /history collapse-on-resume|expand-on-resume|expand-now',
  'History collapsed: {{n}} messages hidden. Use /history expand-now to show.':
    '기록을 접었습니다. 메시지 {{n}}개가 숨겨졌습니다. 표시하려면 /history expand-now를 사용하세요.',
  'Invalid language. Available: {{options}}':
    '잘못된 언어입니다. 사용 가능: {{options}}',
  'Language subcommands do not accept additional arguments.':
    '언어 하위 명령은 추가 인수를 받지 않습니다.',
  'Current UI language: {{lang}}': '현재 UI 언어: {{lang}}',
  'Current LLM output language: {{lang}}': '현재 LLM 출력 언어: {{lang}}',
  'Set UI language': 'UI 언어 설정',
  'Set LLM output language': 'LLM 출력 언어 설정',
  'Usage: /language ui [{{options}}]': '사용법: /language ui [{{options}}]',
  'Usage: /language output <language>': '사용법: /language output <language>',
  'Example: /language output 中文': '예: /language output 中文',
  'Example: /language output English': '예: /language output English',
  'Example: /language output 日本語': '예: /language output 日本語',
  'UI language changed to {{lang}}': 'UI 언어를 {{lang}}(으)로 변경했습니다',
  'LLM output language set to {{lang}}':
    'LLM 출력 언어를 {{lang}}(으)로 설정했습니다',
  'Please restart the application for the changes to take effect.':
    '변경 사항을 적용하려면 애플리케이션을 다시 시작하세요.',
  'Failed to generate LLM output language rule file: {{error}}':
    'LLM 출력 언어 규칙 파일을 생성하지 못했습니다: {{error}}',
  'Invalid command. Available subcommands:':
    '잘못된 명령입니다. 사용 가능한 하위 명령:',
  'Available subcommands:': '사용 가능한 하위 명령:',
  'To request additional UI language packs, please open an issue on GitHub.':
    '추가 UI 언어 팩을 요청하려면 GitHub에 이슈를 열어 주세요.',
  'Available options:': '사용 가능한 옵션:',
  'Set UI language to {{name}}': 'UI 언어를 {{name}}(으)로 설정',
  'Tool Approval Mode': '도구 승인 모드',
  'Analyze only, do not modify files or execute commands':
    '분석만 수행하고 파일을 수정하거나 명령을 실행하지 않음',
  'Require approval for file edits or shell commands':
    '파일 편집 또는 셸 명령에 승인 필요',
  'Automatically approve file edits': '파일 편집 자동 승인',
  'Use classifier to automatically approve safe tool calls':
    '분류기를 사용하여 안전한 도구 호출 자동 승인',
  'Automatically approve all tools': '모든 도구 자동 승인',
  'Workspace approval mode exists and takes priority. User-level change will have no effect.':
    '워크스페이스 승인 모드가 있으며 우선합니다. 사용자 수준 변경은 적용되지 않습니다.',
  'Apply To': '적용 대상',
  'Workspace Settings': '워크스페이스 설정',
  'Open auto-memory folder': '자동 메모리 폴더 열기',
  'Auto-memory: {{status}}': '자동 메모리: {{status}}',
  'Auto-dream: {{status}} · {{lastDream}} · /dream to run':
    '자동 드림: {{status}} · {{lastDream}} · 실행하려면 /dream',
  'Auto-skill: {{status}}': '자동 스킬: {{status}}',
  never: '없음',
  on: '켜짐',
  off: '꺼짐',
  'Remove matching entries from managed auto-memory.':
    '관리되는 자동 메모리에서 일치하는 항목을 제거합니다.',
  'Usage: /forget <memory text to remove>':
    '사용법: /forget <삭제할 메모리 텍스트>',
  'No managed auto-memory entries matched: {{query}}':
    '일치하는 관리 자동 메모리 항목이 없습니다: {{query}}',
  'Bind a GitHub pull request to this session': '이 세션에 GitHub PR 연결',
  'Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    '사용법: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'No PRs bound to this session.': '이 세션에 연결된 PR이 없습니다.',
  'Bound PRs: {{list}}': '연결된 PR: {{list}}',
  'Invalid PR reference. Usage: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]':
    '잘못된 PR 참조입니다. 사용법: /pr [number | url | ~number | unbind <number | url> | depends <delivery-url> (<upstream-url> [--if-empty] | clear)]',
  'Could not resolve PR #{{number}} via gh. Pass the full PR URL instead.':
    'gh를 통해 PR #{{number}}을(를) 확인할 수 없습니다. 대신 전체 PR URL을 전달하세요.',
  'Bound PR #{{number}} to this session: {{url}}':
    'PR #{{number}}을(를) 이 세션에 연결했습니다: {{url}}',
  'PR #{{number}} is already bound to this session: {{url}}':
    'PR #{{number}}은(는) 이미 이 세션에 연결되어 있습니다: {{url}}',
  'Failed to bind PR #{{number}}.': 'PR #{{number}}을(를) 연결하지 못했습니다.',
  'Failed to bind PR #{{number}}: {{message}}':
    'PR #{{number}}을(를) 연결하지 못했습니다: {{message}}',
  'Unbound PR #{{number}} from this session: {{url}}':
    '이 세션에서 PR #{{number}} 연결을 해제했습니다: {{url}}',
  'PR #{{number}} is not bound to this session.':
    'PR #{{number}}은(는) 이 세션에 연결되어 있지 않습니다.',
  'PR #{{number}} is bound to a different URL on this session: {{url}}':
    'PR #{{number}}은(는) 이 세션에서 다른 URL에 연결되어 있습니다: {{url}}',
  'Failed to unbind PR #{{number}}: {{message}}':
    'PR #{{number}} 연결을 해제하지 못했습니다: {{message}}',
  'Could not read the PR bindings for this session.':
    '이 세션의 PR 연결을 읽지 못했습니다.',
  'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.':
    'GitHub CLI (gh)를 사용할 수 없거나 시간이 초과되었습니다. gh 없이 연결하려면 전체 PR URL을 전달하세요.',
  'Consolidate managed auto-memory topic files.':
    '관리되는 자동 메모리 주제 파일을 통합합니다.',
  'Import MCP servers from Claude configs': 'Claude 구성에서 MCP 서버 가져오기',
  'Open MCP management dialog': 'MCP 관리 대화 상자 열기',
  'Could not retrieve tool registry.': '도구 레지스트리를 가져올 수 없습니다.',
  "Successfully authenticated and refreshed tools for '{{name}}'.":
    "'{{name}}'에 대한 인증 및 도구 새로 고침에 성공했습니다.",
  "Re-discovering tools from '{{name}}'...":
    "'{{name}}'에서 도구를 다시 검색하는 중...",
  "Discovered {{count}} tool(s) from '{{name}}'.":
    "'{{name}}'에서 도구 {{count}}개를 검색했습니다.",
  'Authentication complete. Returning to server details...':
    '인증이 완료되었습니다. 서버 세부 정보로 돌아갑니다...',
  'Authentication successful.': '인증에 성공했습니다.',
  'Manage MCP servers': 'MCP 서버 관리',
  'Server Detail': '서버 세부 정보',
  Tools: '도구',
  'Tool Detail': '도구 세부 정보',
  'Loading...': '불러오는 중...',
  'Unknown step': '알 수 없는 단계',
  'Esc to back': '뒤로 가려면 Esc',
  '↑↓ to navigate · Enter to select · Esc to close':
    '↑↓로 이동 · Enter로 선택 · Esc로 닫기',
  '↑↓ to navigate · Enter to select · Esc to back':
    '↑↓로 이동 · Enter로 선택 · Esc로 뒤로',
  '↑↓ to navigate · Enter to confirm · Esc to back':
    '↑↓로 이동 · Enter로 확인 · Esc로 뒤로',
  'User Settings (global)': '사용자 설정(전역)',
  'Workspace Settings (project-specific)': '워크스페이스 설정(프로젝트별)',
  'Disable server:': '서버 사용 안 함:',
  'Select where to add the server to the exclude list:':
    '서버를 제외 목록에 추가할 위치를 선택하세요:',
  'Press Enter to confirm, Esc to cancel': 'Enter로 확인, Esc로 취소',
  'View tools': '도구 보기',
  'View resources': '리소스 보기',
  Reconnect: '다시 연결',
  Enable: '사용',
  Disable: '사용 안 함',
  Authenticate: '인증',
  'Re-authenticate': '다시 인증',
  'Clear Authentication': '인증 지우기',
  'Server:': '서버:',
  'Command:': '명령:',
  'Working Directory:': '작업 디렉터리:',
  'No server selected': '선택된 서버 없음',
  prompts: '프롬프트',
  'Error:': '오류:',
  tool: '도구',
  tools: '도구',
  resource: '리소스',
  resources: '리소스',
  connected: '연결됨',
  connecting: '연결 중',
  disconnected: '연결 끊김',
  'needs authentication': '인증 필요',
  'User MCPs': '사용자 MCP',
  'Project MCPs': '프로젝트 MCP',
  'Extension MCPs': '확장 MCP',
  server: '서버',
  servers: '서버',
  'Add MCP servers to your settings to get started.':
    '시작하려면 설정에 MCP 서버를 추가하세요.',
  'Run qwen --debug to see error logs':
    '오류 로그를 보려면 qwen --debug를 실행하세요',
  'OAuth Authentication': 'OAuth 인증',
  'Authenticating... Please complete the login in your browser.':
    '인증 중... 브라우저에서 로그인을 완료하세요.',
  'Press c to copy the authorization URL to your clipboard.':
    '인증 URL을 클립보드에 복사하려면 c를 누르세요.',
  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.':
    '복사 요청을 터미널로 보냈습니다. 붙여넣은 내용이 비어 있으면 위 URL을 직접 복사하세요.',
  'Cannot write to terminal — copy the URL above manually.':
    '터미널에 쓸 수 없습니다. 위 URL을 직접 복사하세요.',
  'No tools available for this server.':
    '이 서버에서 사용할 수 있는 도구가 없습니다.',
  destructive: '파괴적',
  'read-only': '읽기 전용',
  'open-world': '오픈 월드',
  idempotent: '멱등',
  'Tools for {{serverName}}': '{{serverName}} 도구',
  '{{current}}/{{total}}': '{{current}}/{{total}}',
  required: '필수',
  Parameters: '매개변수',
  'No tool selected': '선택된 도구 없음',
  Server: '서버',
  'No resources available for this server.':
    '이 서버에서 사용할 수 있는 리소스가 없습니다.',
  'Resources for {{serverName}}': '{{serverName}} 리소스',
  'No resource selected': '선택된 리소스 없음',
  'Resource Detail': '리소스 세부 정보',
  'URI:': 'URI:',
  'MIME Type:': 'MIME 유형:',
  'Size:': '크기:',
  '{{count}} bytes': '{{count}}바이트',
  'Reference in chat': '채팅에서 참조',
  'MCP server': 'MCP 서버',
  'MCP resource server': 'MCP 리소스 서버',
  '{{count}} invalid tools': '잘못된 도구 {{count}}개',
  invalid: '잘못됨',
  'invalid: {{reason}}': '잘못됨: {{reason}}',
  'missing name': '이름 없음',
  'missing description': '설명 없음',
  '(unnamed)': '(이름 없음)',
  'Warning: This tool cannot be called by the LLM':
    '경고: 이 도구는 LLM이 호출할 수 없습니다',
  Reason: '이유',
  'Tools must have both name and description to be used by the LLM.':
    'LLM이 사용하려면 도구에 이름과 설명이 모두 있어야 합니다.',
  'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md':
    '프로젝트 요약을 생성하여 .qwen/PROJECT_SUMMARY.md에 저장',
  'No chat client available to generate summary.':
    '요약을 생성할 채팅 클라이언트가 없습니다.',
  'Already generating summary, wait for previous request to complete':
    '이미 요약을 생성 중입니다. 이전 요청이 완료될 때까지 기다리세요',
  'No conversation found to summarize.': '요약할 대화를 찾을 수 없습니다.',
  'Summary path already exists and is not a generated summary: {{path}}':
    '요약 경로가 이미 있으며 생성된 요약이 아닙니다: {{path}}',
  'Summary path must be within the project root.':
    '요약 경로는 프로젝트 루트 안에 있어야 합니다.',
  'Summary path resolves to an existing directory: {{path}}':
    '요약 경로가 기존 디렉터리로 해석됩니다: {{path}}',
  'Summary path ends with a separator but is an existing file: {{path}}':
    '요약 경로가 구분 기호로 끝나지만 기존 파일입니다: {{path}}',
  'Failed to generate project context summary: {{error}}':
    '프로젝트 컨텍스트 요약 생성 실패: {{error}}',
  'Saved project summary to {{filePathForDisplay}}.':
    '프로젝트 요약을 {{filePathForDisplay}}에 저장했습니다.',
  'Saving project summary...': '프로젝트 요약 저장 중...',
  'Generating project summary...': '프로젝트 요약 생성 중...',
  'Processing summary...': '요약 처리 중...',
  'Project summary generated and saved successfully!':
    '프로젝트 요약을 생성하고 저장했습니다!',
  'Saved to: {{filePath}}': '저장 위치: {{filePath}}',
  'Failed to generate summary - no text content received from LLM response':
    '요약 생성 실패 - LLM 응답에서 텍스트 내용을 받지 못했습니다',
  'Switch the model for this session (--fast for suggestion model, [model-id] to switch immediately).':
    '이 세션의 모델을 전환합니다(--fast는 제안 모델, [model-id]는 즉시 전환).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, [model-id] to switch immediately).':
    '이 세션의 모델을 전환합니다(--fast는 제안 모델, --voice는 음성 전사 모델, [model-id]는 즉시 전환).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    '이 세션의 모델을 전환합니다(--fast는 제안 모델, --voice는 음성 전사 모델, --vision은 비전 브리지 모델, --project는 프로젝트 설정에 저장, --global은 사용자 설정에 저장, [model-id]는 즉시 전환, 또는 [model-id] [prompt]로 다른 모델에서 일회성 프롬프트를 실행합니다. 인라인 프롬프트는 @file 확장 없이 그대로 전송됩니다).',
  'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).':
    '이 세션의 모델을 전환합니다(--fast는 제안 모델, --voice는 음성 전사 모델, --vision은 비전 브리지 모델, --compaction은 채팅 압축 모델, --image는 이미지 생성 모델, --project는 프로젝트 설정에 저장, --global은 사용자 설정에 저장, [model-id]는 즉시 전환, 또는 [model-id] [prompt]로 다른 모델에서 일회성 프롬프트를 실행합니다. 인라인 프롬프트는 @file 확장 없이 그대로 전송됩니다).',
  "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.":
    "이 모드에서는 인라인 일회성 재정의를 지원하지 않습니다. 먼저 '/model {{model}}'을 실행한 다음 프롬프트를 보내세요.",
  "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.":
    "인라인 일회성 재정의로는 프로바이더를 전환할 수 없습니다. '{{model}}'은(는) 다른 프로바이더에 속합니다. 먼저 '/model {{model}}'을 실행한 다음 프롬프트를 보내세요.",
  "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.":
    "⚠ '{{model}}'은(는) 알려진 이미지 지원 모델이 아닙니다. 비전 브리지가 이미지에서 실패할 수 있습니다.",
  'Set a lighter model for prompt suggestions and speculative execution':
    '프롬프트 제안 및 추측 실행용 가벼운 모델 설정',
  'Toggle voice dictation input': '음성 받아쓰기 입력 전환',
  'Set the model for voice transcription': '음성 전사 모델 설정',
  'Set the image-capable model used to transcribe images for a text-only main model':
    '텍스트 전용 기본 모델을 위해 이미지를 전사하는 이미지 지원 모델 설정',
  'Set the model used to generate images': '이미지 생성에 사용할 모델 설정',
  'Set the model used for chat compression (auto-compaction)':
    '채팅 압축(자동 압축)에 사용할 모델 설정',
  'Persist the model selection to the project settings (workspace scope)':
    '모델 선택을 프로젝트 설정에 저장(워크스페이스 범위)',
  'Persist the model selection to the user settings (global scope)':
    '모델 선택을 사용자 설정에 저장(전역 범위)',
  'Select Fast Model': '빠른 모델 선택',
  'Select Vision Model': '비전 모델 선택',
  'Select Image Model': '이미지 모델 선택',
  'Select Compaction Model': '압축 모델 선택',
  'Select Voice Model': '음성 모델 선택',
  'Vision Model': '비전 모델',
  'Image Model': '이미지 모델',
  'Compaction Model': '압축 모델',
  'Compaction model override cleared': '압축 모델 재정의를 지웠습니다',
  'Current compaction model: {{compactionModel}}\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.':
    '현재 압축 모델: {{compactionModel}}\n압축 모델을 설정하려면 "/model --compaction <model-id>"를 사용하고, 재정의를 지우려면 "/model --compaction clear"를 사용하세요.',
  'not set (falls back to the main model)': '설정되지 않음(기본 모델로 대체)',
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --compaction without a model to choose from configured models.':
    'settings.modelProviders에서 모델을 구성하고 필요한 환경 변수가 설정되어 있는지 확인하세요. 대화형 모드에서는 /auth를 실행하여 프로바이더를 구성하거나 전환하거나, 모델 없이 /model --compaction을 실행하여 구성된 모델 중에서 선택하세요.',
  'Voice Model': '음성 모델',
  'No voice detected. Please start speaking':
    '음성이 감지되지 않았습니다. 말하기를 시작하세요',
  'Selected compaction model is unavailable.':
    '선택한 압축 모델을 사용할 수 없습니다.',
  'Selected voice model is unavailable.':
    '선택한 음성 모델을 사용할 수 없습니다.',
  'Selected image model is unavailable.':
    '선택한 이미지 모델을 사용할 수 없습니다.',
  "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.":
    "음성 모델 '{{model}}'이(가) 두 번 이상 구성되어 있습니다. 음성 전사용으로 선택하기 전에 중복된 모델 ID를 제거하세요.",
  'Voice dictation: {{status}} (mode: {{mode}}, {{modelText}}).':
    '음성 받아쓰기: {{status}} (모드: {{mode}}, {{modelText}}).',
  'model: {{voiceModel}}': '모델: {{voiceModel}}',
  'no voice model selected': '선택된 음성 모델 없음',
  'Voice dictation disabled.': '음성 받아쓰기를 사용하지 않습니다.',
  'Usage: /voice [hold|tap|off|status]': '사용법: /voice [hold|tap|off|status]',
  'No voice model selected. Run /model --voice to choose one before enabling voice dictation.':
    '선택된 음성 모델이 없습니다. 음성 받아쓰기를 사용하기 전에 /model --voice를 실행하여 선택하세요.',
  'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using {{voiceModel}}.':
    '음성 받아쓰기를 사용합니다(탭 모드). 빈 프롬프트에서 Space를 눌러 시작하고, 다시 누르거나 말을 멈추면 중지하고 제출합니다. 사용 모델: {{voiceModel}}.',
  'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with {{voiceModel}}.':
    '음성 받아쓰기를 사용합니다(홀드 모드). 빈 프롬프트에서 Space를 누른 채로 {{voiceModel}}로 받아쓰세요.',
  'No models are configured.': '구성된 모델이 없습니다.',
  'Configured models: {{models}}.': '구성된 모델: {{models}}.',
  'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.':
    'settings.modelProviders에 고유한 모델 ID를 구성하거나 /model --voice를 실행하여 사용 가능한 모델을 선택하세요.',
  "Voice model '{{modelName}}' is not configured.":
    "음성 모델 '{{modelName}}'이(가) 구성되어 있지 않습니다.",
  "Voice model '{{modelName}}' cannot be used for transcription.":
    "음성 모델 '{{modelName}}'은(는) 전사에 사용할 수 없습니다.",
  "Voice model '{{modelName}}' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.":
    "음성 모델 '{{modelName}}'은(는) 전사에 사용할 수 없습니다. settings.modelProviders에서 baseUrl이 있는 OpenAI 호환 모델을 구성하세요.",
  'Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.':
    'settings.modelProviders에서 baseUrl이 있는 OpenAI 호환 모델을 구성하세요.',
  'Microphone access is denied. Enable it for your terminal in System Settings → Privacy & Security → Microphone, then restart voice dictation.':
    '마이크 접근이 거부되었습니다. 시스템 설정 → 개인정보 보호 및 보안 → 마이크에서 터미널에 허용한 다음 음성 받아쓰기를 다시 시작하세요.',
  'Voice dictation is not supported on {{platform}}.':
    '{{platform}}에서는 음성 받아쓰기를 지원하지 않습니다.',
  'Voice dictation needs microphone access, which is unavailable in this WSL session. Use WSLg/PulseAudio, or run Qwen Code on a host with a microphone.':
    '음성 받아쓰기에는 마이크 접근이 필요하지만 이 WSL 세션에서는 사용할 수 없습니다. WSLg/PulseAudio를 사용하거나 마이크가 있는 호스트에서 Qwen Code를 실행하세요.',
  'Voice dictation needs microphone access. macOS will ask the first time you record — approve it, then start again. Your first recording may be empty while the dialog is open.':
    '음성 받아쓰기에는 마이크 접근이 필요합니다. 처음 녹음할 때 macOS가 권한을 요청합니다. 허용한 다음 다시 시작하세요. 대화 상자가 열려 있는 동안 첫 녹음은 비어 있을 수 있습니다.',
  'Voice: recording': '음성: 녹음 중',
  'Voice: transcribing': '음성: 전사 중',
  'Voice: refining': '음성: 다듬는 중',
  'listening…': '듣는 중…',
  'transcribing…': '전사 중…',
  'refining…': '다듬는 중…',
  'Content generator configuration not available.':
    '콘텐츠 생성기 구성을 사용할 수 없습니다.',
  'Authentication type not available.': '인증 유형을 사용할 수 없습니다.',
  'No models available for the current authentication type ({{authType}}).':
    '현재 인증 유형({{authType}})에서 사용할 수 있는 모델이 없습니다.',
  ' (not in model registry)': ' (모델 레지스트리에 없음)',
  'Starting a new session, resetting chat, and clearing terminal.':
    '새 세션을 시작하고, 채팅을 재설정하고, 터미널을 지웁니다.',
  'Starting a new session and clearing.': '새 세션을 시작하고 지웁니다.',
  'Already compressing, wait for previous request to complete':
    '이미 압축 중입니다. 이전 요청이 완료될 때까지 기다리세요',
  'Failed to compress chat history.': '채팅 기록 압축에 실패했습니다.',
  'Failed to compress chat history: {{error}}':
    '채팅 기록 압축 실패: {{error}}',
  'Compressing chat history': '채팅 기록 압축 중',
  'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.':
    '채팅 기록을 {{originalTokens}} 토큰에서 {{newTokens}} 토큰으로 압축했습니다.',
  'Compression was not beneficial for this history size.':
    '이 기록 크기에는 압축이 효과가 없었습니다.',
  'Chat history compression did not reduce size. This may indicate issues with the compression prompt.':
    '채팅 기록 압축으로 크기가 줄지 않았습니다. 압축 프롬프트에 문제가 있을 수 있습니다.',
  'Could not compress chat history due to a token counting error.':
    '토큰 계산 오류로 채팅 기록을 압축할 수 없습니다.',
  'Could not compress chat history because the compression summary was empty.':
    '압축 요약이 비어 있어 채팅 기록을 압축할 수 없습니다.',
  'Could not compress chat history because the compression summary was truncated.':
    '압축 요약이 잘려 채팅 기록을 압축할 수 없습니다.',
  'Could not compress chat history due to an API error.':
    'API 오류로 채팅 기록을 압축할 수 없습니다.',
  'Could not compress chat history due to an API error: {{detail}}.':
    'API 오류로 채팅 기록을 압축할 수 없습니다: {{detail}}.',
  'Could not compress chat history because it is too large for the context window.':
    '채팅 기록이 컨텍스트 창에 비해 너무 커서 압축할 수 없습니다.',
  'Configuration is not available.': '구성을 사용할 수 없습니다.',
  'Please provide at least one path to add.':
    '추가할 경로를 하나 이상 지정하세요.',
  'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.':
    '제한적인 샌드박스 프로필에서는 /directory add 명령을 지원하지 않습니다. 대신 세션을 시작할 때 --include-directories를 사용하세요.',
  "Error adding '{{path}}': {{error}}": "'{{path}}' 추가 오류: {{error}}",
  'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}':
    '다음 디렉터리에 QWEN.md 파일이 있으면 추가했습니다:\n- {{directories}}',
  'Error refreshing memory: {{error}}': '메모리 새로 고침 오류: {{error}}',
  'Successfully added directories:\n- {{directories}}':
    '디렉터리를 추가했습니다:\n- {{directories}}',
  'Current workspace directories:\n{{directories}}':
    '현재 워크스페이스 디렉터리:\n{{directories}}',
  'Please open the following URL in your browser to view the documentation:\n{{url}}':
    '문서를 보려면 브라우저에서 다음 URL을 여세요:\n{{url}}',
  'Opening documentation in your browser: {{url}}':
    '브라우저에서 문서를 여는 중: {{url}}',
  'Do you want to proceed?': '계속할까요?',
  'Yes, allow once': '예, 한 번만 허용',
  'Allow always': '항상 허용',
  Yes: '예',
  No: '아니요',
  'No (esc)': '아니요 (esc)',
  'Modify in progress:': '수정 중:',
  'Save and close external editor to continue':
    '계속하려면 외부 편집기를 저장하고 닫으세요',
  'Apply this change?': '이 변경을 적용할까요?',
  'Yes, allow always': '예, 항상 허용',
  'Modify with external editor': '외부 편집기로 수정',
  'No, suggest changes (esc)': '아니요, 변경 제안 (esc)',
  "Allow execution of: '{{command}}'?": "'{{command}}' 실행을 허용할까요?",
  'Always allow in this project': '이 프로젝트에서 항상 허용',
  'Always allow {{action}} in this project':
    '이 프로젝트에서 {{action}} 항상 허용',
  'Always allow for this user': '이 사용자에 대해 항상 허용',
  'Always allow {{action}} for this user':
    '이 사용자에 대해 {{action}} 항상 허용',
  'Yes, restore previous mode ({{mode}})': '예, 이전 모드로 복원 ({{mode}})',
  'Yes, and auto-accept edits': '예, 편집 자동 수락',
  'Yes, and manually approve edits': '예, 편집 수동 승인',
  'No, keep planning (esc)': '아니요, 계획 계속 (esc)',
  'URLs to fetch:': '가져올 URL:',
  'MCP Server: {{server}}': 'MCP 서버: {{server}}',
  'Tool: {{tool}}': '도구: {{tool}}',
  'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?':
    'MCP 도구 "{{tool}}" 실행을 서버 "{{server}}"에서 허용할까요?',
  'Shell Command Execution': '셸 명령 실행',
  'A custom command wants to run the following shell commands:':
    '사용자 지정 명령이 다음 셸 명령을 실행하려고 합니다:',
  'Current Plan:': '현재 계획:',
  'Progress: {{done}}/{{total}} tasks completed':
    '진행: {{done}}/{{total}}개 작업 완료',
  ', {{inProgress}} in progress': ', {{inProgress}}개 진행 중',
  'Pending Tasks:': '대기 중인 작업:',
  'What would you like to do?': '무엇을 하시겠습니까?',
  'Choose how to proceed with your session:':
    '세션을 어떻게 진행할지 선택하세요:',
  'Start new chat session': '새 채팅 세션 시작',
  'Continue previous conversation': '이전 대화 계속',
  'Welcome back! (Last updated: {{timeAgo}})':
    '다시 오신 것을 환영합니다! (마지막 업데이트: {{timeAgo}})',
  'Overall Goal:': '전체 목표:',
  'Connect a Provider': '프로바이더 연결',
  'You must connect a provider to proceed. Press Ctrl+C again to exit.':
    '계속하려면 프로바이더를 연결해야 합니다. 종료하려면 Ctrl+C를 다시 누르세요.',
  'Terms of Services and Privacy Notice': '서비스 약관 및 개인정보 보호 고지',
  'Qwen OAuth': 'Qwen OAuth',
  'Discontinued — switch to Coding Plan or API Key':
    '지원 종료 — Coding Plan 또는 API Key로 전환하세요',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select Coding Plan or API Key instead.':
    'Qwen OAuth 무료 등급은 2026-04-15에 종료되었습니다. 대신 Coding Plan 또는 API Key를 선택하세요.',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.':
    'Qwen OAuth 무료 등급은 2026-04-15에 종료되었습니다. 다른 프로바이더의 모델을 선택하거나 /auth를 실행하여 전환하세요.',
  '\n⚠ Qwen OAuth free tier was discontinued on 2026-04-15. Please select another option.\n':
    '\n⚠ Qwen OAuth 무료 등급은 2026-04-15에 종료되었습니다. 다른 옵션을 선택하세요.\n',
  'Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    '유료 · 5시간당 최대 6,000회 요청 · 모든 Alibaba Cloud Coding Plan 모델',
  'For teams · Paid · Up to 6,000 requests/5 hrs · All Alibaba Cloud Coding Plan Models':
    '팀용 · 유료 · 5시간당 최대 6,000회 요청 · 모든 Alibaba Cloud Coding Plan 모델',
  'For individual developers · Pay per model call · 5-hour/weekly quotas':
    '개인 개발자용 · 모델 호출당 과금 · 5시간/주간 할당량',
  Subscribe: '구독',
  'Paid subscription plans from Alibaba Cloud ModelStudio':
    'Alibaba Cloud ModelStudio의 유료 구독 요금제',
  'Select Subscription Plan': '구독 요금제 선택',
  'Alibaba Cloud Coding Plan': 'Alibaba Cloud Coding Plan',
  'Alibaba Cloud Token Plan': 'Alibaba Cloud Token Plan',
  'Pay-as-you-go tokens · Configure ModelStudio standard API key':
    '종량제 토큰 · ModelStudio 표준 API 키 구성',
  'For individuals · Pay-as-you-go tokens · Dedicated Token Plan endpoint':
    '개인용 · 종량제 토큰 · 전용 Token Plan 엔드포인트',
  'For teams/companies · Credits deducted by token usage · Dedicated API key and base URL':
    '팀/회사용 · 토큰 사용량에 따라 크레딧 차감 · 전용 API 키 및 base URL',
  'Token Plan documentation': 'Token Plan 문서',
  'Bring your own API key': '자체 API 키 사용',
  'Browser-based authentication with third-party providers (e.g. OpenRouter, ModelScope)':
    '타사 프로바이더를 사용한 브라우저 기반 인증(예: OpenRouter, ModelScope)',
  'Authentication is enforced to be {{enforcedType}}, but you are currently using {{currentType}}.':
    '인증이 {{enforcedType}}(으)로 강제되어 있지만 현재 {{currentType}}을(를) 사용 중입니다.',
  'Qwen Subscription': 'Qwen Subscription',
  'Qwen Account with Subscription': '구독이 있는 Qwen 계정',
  'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai':
    'chat.qwen.ai에서 Plus/Pro 요금제로 Qwen Code + Agent를 잠금 해제하세요',
  'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.':
    '브라우저에서 chat.qwen.ai를 여는 중… Qwen Code를 연결하려면 그곳에서 로그인하세요.',
  "If the browser didn't open, visit:":
    '브라우저가 열리지 않았다면 다음으로 이동하세요:',
  'Waiting for sign-in…': '로그인 대기 중…',
  'c to copy link · Esc to cancel': 'c로 링크 복사 · Esc로 취소',
  'Authentication timed out. Please try again or select a different authentication method.':
    '인증 시간이 초과되었습니다. 다시 시도하거나 다른 인증 방법을 선택하세요.',
  'Signed in as {{email}}': '{{email}}(으)로 로그인됨',
  'Signed in successfully · {{email}}': '로그인 성공 · {{email}}',
  'Current plan: Qwen {{plan}}. Qwen Code is ready.':
    '현재 요금제: Qwen {{plan}}. Qwen Code를 사용할 수 있습니다.',
  'Model: {{model}}. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.':
    '모델: {{model}}. 요금제를 업그레이드하려면 /upgrade, 사용량을 보려면 /usage, 모델을 전환하려면 /model, 추론 강도를 변경하려면 /effort를 실행하세요.',
  'Common commands: /usage   /upgrade   /model   /effort   /status   /logout':
    '자주 쓰는 명령: /usage   /upgrade   /model   /effort   /status   /logout',
  'Signed in as {{email}} (Qwen {{plan}})':
    '{{email}}(으)로 로그인됨 (Qwen {{plan}})',
  'Qwen {{plan}} is active · usage is included with your plan':
    'Qwen {{plan}} 활성 · 사용량이 요금제에 포함됩니다',
  'Model: {{model}}': '모델: {{model}}',
  'Qwen Code is included with Qwen Plus and Pro':
    'Qwen Code는 Qwen Plus 및 Pro에 포함됩니다',
  "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.":
    '{{plan}} 계정으로 로그인되어 있으며, 이 계정에는 Qwen Code가 포함되지 않습니다. 브라우저에서 Plus 또는 Pro를 선택하세요. 구독하면 이 터미널이 자동으로 계속됩니다.',
  'Waiting for your subscription to become active…':
    '구독이 활성화되기를 기다리는 중…',
  'Your Qwen session has expired. Run /auth to sign in again.':
    'Qwen 세션이 만료되었습니다. 다시 로그인하려면 /auth를 실행하세요.',
  'Your login credentials are no longer valid. Run /auth to sign in again.':
    '로그인 자격 증명이 더 이상 유효하지 않습니다. 다시 로그인하려면 /auth를 실행하세요.',
  'Checking your subscription…': '구독 확인 중…',
  'Retry Connection': '연결 다시 시도',
  'View Plans': '요금제 보기',
  'Opens the Qwen Code plans page in your browser':
    '브라우저에서 Qwen Code 요금제 페이지를 엽니다',
  'Switch Provider': '프로바이더 전환',
  'Use another account': '다른 계정 사용',
  'Choose another model provider': '다른 모델 프로바이더 선택',
  'Sign out': '로그아웃',
  'Enter to select, ↑↓ to navigate · Esc to close':
    'Enter로 선택, ↑↓로 이동 · Esc로 닫기',
  'Qwen OAuth Authentication': 'Qwen OAuth 인증',
  'Please visit this URL to authorize:': '승인하려면 이 URL을 방문하세요:',
  'Waiting for authorization': '승인 대기 중',
  'Time remaining:': '남은 시간:',
  'Qwen OAuth Authentication Timeout': 'Qwen OAuth 인증 시간 초과',
  'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.':
    'OAuth 토큰이 만료되었습니다({{seconds}}초 초과). 인증 방법을 다시 선택하세요.',
  'Press any key to return to authentication type selection.':
    '인증 유형 선택으로 돌아가려면 아무 키나 누르세요.',
  'Waiting for Qwen OAuth authentication...': 'Qwen OAuth 인증 대기 중...',
  'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.':
    'OpenAI 호환 인증용 API 키가 없습니다. settings.security.auth.apiKey를 설정하거나 {{envKeyHint}} 환경 변수를 설정하세요.',
  '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.':
    '{{envKeyHint}} 환경 변수를 찾을 수 없습니다. .env 파일 또는 환경 변수에 설정하세요.',
  '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.':
    '{{envKeyHint}} 환경 변수를 찾을 수 없습니다(또는 settings.security.auth.apiKey를 설정하세요). .env 파일 또는 환경 변수에 설정하세요.',
  'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.':
    'OpenAI 호환 인증용 API 키가 없습니다. {{envKeyHint}} 환경 변수를 설정하세요.',
  'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.':
    'Anthropic 프로바이더에 modelProviders[].baseUrl의 필수 baseUrl이 없습니다.',
  'ANTHROPIC_BASE_URL environment variable not found.':
    'ANTHROPIC_BASE_URL 환경 변수를 찾을 수 없습니다.',
  'Invalid auth method selected.': '잘못된 인증 방법이 선택되었습니다.',
  'Failed to authenticate. Message: {{message}}':
    '인증에 실패했습니다. 메시지: {{message}}',
  'Authenticated successfully with {{authType}} credentials.':
    '{{authType}} 자격 증명으로 인증했습니다.',
  'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}':
    '잘못된 QWEN_DEFAULT_AUTH_TYPE 값: "{{value}}". 유효한 값: {{validValues}}',
  'Select Model': '모델 선택',
  ' (this project)': ' (이 프로젝트)',
  ' (global)': ' (전역)',
  'API Key': 'API 키',
  '(default)': '(기본값)',
  '(not set)': '(설정되지 않음)',
  Modality: '모달리티',
  'Context Window': '컨텍스트 창',
  text: '텍스트',
  'text-only': '텍스트만',
  image: '이미지',
  pdf: 'PDF',
  audio: '오디오',
  video: '동영상',
  'not set': '설정되지 않음',
  'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.':
    '현재 음성 모델: {{voiceModel}}\n음성 모델을 설정하려면 "/model --voice <model-id>"를 사용하세요.',
  'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.':
    '현재 비전 모델: {{visionModel}}\n비전 브리지 모델을 설정하려면 "/model --vision <model-id>"를 사용하세요.',
  'Set the vision bridge timeout in seconds (use with --vision)':
    '비전 브리지 제한 시간을 초 단위로 설정합니다(--vision과 함께 사용)',
  '--timeout can only be used with --vision.':
    '--timeout은 --vision과 함께만 사용할 수 있습니다.',
  'Invalid --timeout value "{{value}}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.':
    '잘못된 --timeout 값 "{{value}}". 60, 60s 또는 90000ms처럼 양의 정수 초를 사용하세요.',
  'Vision bridge timeout: {{timeout}}': '비전 브리지 제한 시간: {{timeout}}',
  'Saved vision bridge timeout {{timeout}}{{scope}}. A higher-priority setting keeps the effective timeout at {{effectiveTimeout}}.':
    '비전 브리지 제한 시간 {{timeout}}{{scope}}을(를) 저장했습니다. 더 높은 우선순위 설정 때문에 실제 제한 시간은 {{effectiveTimeout}}입니다.',
  'Vision bridge timeout: {{timeout}}\nUse "/model --vision --timeout <seconds>" to change it.':
    '비전 브리지 제한 시간: {{timeout}}\n변경하려면 "/model --vision --timeout <seconds>"를 사용하세요.',
  '{{timeout}} (default)': '{{timeout}} (기본값)',
  'Current image model: {{imageModel}}\nUse "/model --image <model-id>" to set the image generation model.':
    '현재 이미지 모델: {{imageModel}}\n이미지 생성 모델을 설정하려면 "/model --image <model-id>"를 사용하세요.',
  "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.":
    "음성 모델 '{{modelName}}'이(가) 모호합니다. /model --voice를 사용하기 전에 고유한 모델 ID를 구성하세요.",
  "Image model '{{modelName}}' matches multiple configured endpoints. Run /model --image without an argument and choose the exact endpoint.":
    "이미지 모델 '{{modelName}}'이(가) 여러 구성된 엔드포인트와 일치합니다. 인수 없이 /model --image를 실행한 다음 정확한 엔드포인트를 선택하세요.",
  "Image model '{{modelName}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "이미지 모델 '{{modelName}}'은(는) 유효한 HTTPS baseUrl과 자격 증명 환경 변수를 선언해야 합니다.",
  "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.":
    "'{{model}}'은(는) 유효한 HTTPS baseUrl과 자격 증명 환경 변수를 선언해야 합니다.",
  none: '없음',
  unknown: '알 수 없음',
  'Manage folder trust settings': '폴더 신뢰 설정 관리',
  'Manage permission rules': '권한 규칙 관리',
  Allow: '허용',
  Ask: '확인',
  Deny: '거부',
  Workspace: '워크스페이스',
  "Qwen Code won't ask before using allowed tools.":
    'Qwen Code는 허용된 도구를 사용하기 전에 확인하지 않습니다.',
  'Qwen Code will ask before using these tools.':
    'Qwen Code는 이 도구들을 사용하기 전에 확인합니다.',
  'Qwen Code is not allowed to use denied tools.':
    'Qwen Code는 거부된 도구를 사용할 수 없습니다.',
  'Manage trusted directories for this workspace.':
    '이 워크스페이스의 신뢰할 수 있는 디렉터리를 관리합니다.',
  'Any use of the {{tool}} tool': '{{tool}} 도구의 모든 사용',
  "{{tool}} commands matching '{{pattern}}'":
    "'{{pattern}}'과(와) 일치하는 {{tool}} 명령",
  'From user settings': '사용자 설정에서',
  'From project settings': '프로젝트 설정에서',
  'From session': '세션에서',
  'Project settings': '프로젝트 설정',
  'Checked in at .qwen/settings.json': '.qwen/settings.json에 체크인됨',
  'User settings': '사용자 설정',
  'Saved in at ~/.qwen/settings.json': '~/.qwen/settings.json에 저장됨',
  'Add a new rule…': '새 규칙 추가…',
  'Add {{type}} permission rule': '{{type}} 권한 규칙 추가',
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    '권한 규칙은 도구 이름이며, 선택적으로 괄호 안에 지정자를 붙입니다.',
  'e.g.,': '예:',
  or: '또는',
  'Enter permission rule…': '권한 규칙 입력…',
  'Enter to submit · Esc to cancel': 'Enter로 제출 · Esc로 취소',
  'Where should this rule be saved?': '이 규칙을 어디에 저장할까요?',
  'Enter to confirm · Esc to cancel': 'Enter로 확인 · Esc로 취소',
  'Delete {{type}} rule?': '{{type}} 규칙을 삭제할까요?',
  'Are you sure you want to delete this permission rule?':
    '이 권한 규칙을 삭제하시겠습니까?',
  'Permissions:': '권한:',
  '(←/→ or tab to cycle)': '(←/→ 또는 Tab으로 전환)',
  'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel':
    '↑↓로 이동 · Enter로 선택 · 입력하여 검색 · Esc로 취소',
  'Search…': '검색…',
  'Add directory…': '디렉터리 추가…',
  'Add directory to workspace': '워크스페이스에 디렉터리 추가',
  'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.':
    'Qwen Code는 워크스페이스의 파일을 읽을 수 있으며, 편집 자동 수락이 켜져 있으면 편집할 수 있습니다.',
  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    'Qwen Code는 이 디렉터리의 파일을 읽을 수 있으며, 편집 자동 수락이 켜져 있으면 편집할 수 있습니다.',
  'Enter the path to the directory:': '디렉터리 경로를 입력하세요:',
  'Enter directory path…': '디렉터리 경로 입력…',
  'Tab to complete · Enter to add · Esc to cancel':
    'Tab으로 완성 · Enter로 추가 · Esc로 취소',
  'Remove directory?': '디렉터리를 제거할까요?',
  'Are you sure you want to remove this directory from the workspace?':
    '이 디렉터리를 워크스페이스에서 제거하시겠습니까?',
  '  (Original working directory)': '  (원래 작업 디렉터리)',
  '  (from settings)': '  (설정에서)',
  'Directory does not exist.': '디렉터리가 존재하지 않습니다.',
  'Path is not a directory.': '경로가 디렉터리가 아닙니다.',
  'This directory is already in the workspace.':
    '이 디렉터리는 이미 워크스페이스에 있습니다.',
  'Already covered by existing directory: {{dir}}':
    '기존 디렉터리에 이미 포함되어 있습니다: {{dir}}',
  'Using:': '사용 중:',
  '{{count}} open file': '열린 파일 {{count}}개',
  '{{count}} open files': '열린 파일 {{count}}개',
  '(ctrl+g to view)': '(Ctrl+G로 보기)',
  '{{count}} {{name}} file': '{{name}} 파일 {{count}}개',
  '{{count}} {{name}} files': '{{name}} 파일 {{count}}개',
  '{{count}} MCP server': 'MCP 서버 {{count}}개',
  '{{count}} MCP servers': 'MCP 서버 {{count}}개',
  '{{count}} Blocked': '차단 {{count}}개',
  '(ctrl+t to view)': '(Ctrl+T로 보기)',
  '(ctrl+t to toggle)': '(Ctrl+T로 전환)',
  'Press Ctrl+C again to exit.': '종료하려면 Ctrl+C를 다시 누르세요.',
  'Press Ctrl+D again to exit.': '종료하려면 Ctrl+D를 다시 누르세요.',
  'Press Esc again to clear.': '지우려면 Esc를 다시 누르세요.',
  'Ctrl+Q to queue · ↑ to edit queued messages':
    'Ctrl+Q로 대기열에 넣기 · ↑로 대기 메시지 편집',
  'Enter to steer · Ctrl+Q to queue':
    'Enter로 현재 작업에 반영 · Ctrl+Q로 대기열에 넣기',
  '{{count}} queued': '{{count}}개 대기 중',
  'Queue message for the next turn': '다음 턴을 위해 메시지 대기열에 넣기',
  'No MCP servers configured.': '구성된 MCP 서버가 없습니다.',
  '◌ MCP servers are starting up ({{count}} initializing)...':
    '◌ MCP 서버를 시작하는 중({{count}}개 초기화 중)...',
  'Note: First startup may take longer. Tool availability will update automatically.':
    '참고: 첫 시작은 더 오래 걸릴 수 있습니다. 도구 사용 가능 여부는 자동으로 업데이트됩니다.',
  'Configured MCP servers:': '구성된 MCP 서버:',
  Ready: '준비됨',
  'Starting... (first startup may take longer)':
    '시작 중... (첫 시작은 더 오래 걸릴 수 있습니다)',
  Disconnected: '연결 끊김',
  '{{count}} tool': '도구 {{count}}개',
  '{{count}} tools': '도구 {{count}}개',
  '{{count}} prompt': '프롬프트 {{count}}개',
  '{{count}} prompts': '프롬프트 {{count}}개',
  '(from {{extensionName}})': '({{extensionName}}에서)',
  OAuth: 'OAuth',
  'OAuth expired': 'OAuth 만료됨',
  'OAuth not authenticated': 'OAuth 인증되지 않음',
  'tools and prompts will appear when ready':
    '준비되면 도구와 프롬프트가 표시됩니다',
  '{{count}} tools cached': '캐시된 도구 {{count}}개',
  'Tools:': '도구:',
  'Parameters:': '매개변수:',
  'Prompts:': '프롬프트:',
  'Resources:': '리소스:',
  Blocked: '차단됨',
  '★ Tips:': '★ 팁:',
  Use: '사용',
  'to show server and tool descriptions': '서버 및 도구 설명 표시',
  'to show tool parameter schemas': '도구 매개변수 스키마 표시',
  'to hide descriptions': '설명 숨기기',
  'to authenticate with OAuth-enabled servers': 'OAuth 지원 서버 인증',
  Press: '누르기',
  'to toggle tool descriptions on/off': '도구 설명 표시/숨기기 전환',
  "Starting OAuth authentication for MCP server '{{name}}'...":
    "MCP 서버 '{{name}}'의 OAuth 인증을 시작하는 중...",
  'Tips:': '팁:',
  'Use /compress when the conversation gets long to summarize history and free up context.':
    '대화가 길어지면 /compress로 기록을 요약하고 컨텍스트를 확보하세요.',
  'Start a fresh idea with /clear or /new; the previous session stays available in history.':
    '/clear 또는 /new로 새 아이디어를 시작하세요. 이전 세션은 기록에 남아 있습니다.',
  'Use /bug to submit issues to the maintainers when something goes off.':
    '문제가 생기면 /bug로 메인테이너에게 이슈를 제출하세요.',
  'Switch auth type quickly with /auth.':
    '/auth로 인증 유형을 빠르게 전환할 수 있습니다.',
  'You can run any shell commands from Qwen Code using ! (e.g. !ls).':
    'Qwen Code에서 !를 사용해 모든 셸 명령을 실행할 수 있습니다(예: !ls).',
  'Type / to open the command popup; Tab autocompletes slash commands and saved prompts.':
    '/를 입력하면 명령 팝업이 열립니다. Tab으로 슬래시 명령과 저장된 프롬프트를 자동 완성할 수 있습니다.',
  'You can resume a previous conversation by running qwen --continue or qwen --resume.':
    'qwen --continue 또는 qwen --resume을 실행하면 이전 대화를 재개할 수 있습니다.',
  'You can switch permission mode quickly with Shift+Tab or /approval-mode.':
    'Shift+Tab 또는 /approval-mode로 권한 모드를 빠르게 전환할 수 있습니다.',
  'You can switch permission mode quickly with Tab or /approval-mode.':
    'Tab 또는 /approval-mode로 권한 모드를 빠르게 전환할 수 있습니다.',
  'Try /insight to generate personalized insights from your chat history.':
    '/insight로 채팅 기록에서 맞춤 인사이트를 생성해 보세요.',
  'Add a QWEN.md file to give Qwen Code persistent project context.':
    'QWEN.md 파일을 추가하면 Qwen Code에 지속적인 프로젝트 컨텍스트를 제공할 수 있습니다.',
  'Use /btw to ask a quick side question without disrupting the conversation.':
    '대화를 방해하지 않고 /btw로 짧은 부가 질문을 할 수 있습니다.',
  'Context is almost full! Run /compress now or start /new to continue.':
    '컨텍스트가 거의 가득 찼습니다! 계속하려면 지금 /compress를 실행하거나 /new를 시작하세요.',
  'Context is getting full. Use /compress to free up space.':
    '컨텍스트가 가득 차고 있습니다. /compress로 공간을 확보하세요.',
  'Long conversation? /compress summarizes history to free context.':
    '대화가 길어졌나요? /compress는 기록을 요약해 컨텍스트를 확보합니다.',
  'Agent powering down. Goodbye!': '에이전트를 종료합니다. 안녕히 가세요!',
  'To continue this session, run': '이 세션을 계속하려면 다음을 실행하세요:',
  'Interaction Summary': '상호작용 요약',
  'Session ID:': '세션 ID:',
  'Tool Calls:': '도구 호출:',
  'Success Rate:': '성공률:',
  'User Agreement:': '사용자 동의:',
  reviewed: '검토됨',
  'Code Changes:': '코드 변경:',
  Performance: '성능',
  'Generation Metrics': '생성 지표',
  'Latest Request': '최근 요청',
  'Generation Time': '생성 시간',
  'Average TTFT': '평균 TTFT',
  'Session TPS': '세션 TPS',
  'Wall Time:': '경과 시간:',
  'Agent Active:': '에이전트 활성 시간:',
  'API Time:': 'API 시간:',
  'Tool Time:': '도구 시간:',
  'Session Stats': '세션 통계',
  'Model Usage': '모델 사용량',
  Reqs: '요청',
  'Input Tokens': '입력 토큰',
  'Output Tokens': '출력 토큰',
  'Output (incl. Reasoning)': '출력(추론 포함)',
  'Savings Highlight:': '절약 하이라이트:',
  'of input tokens were served from the cache, reducing costs.':
    '만큼의 입력 토큰이 캐시에서 제공되어 비용이 절감되었습니다.',
  'Tip: For a full token breakdown, run `/stats model`.':
    '팁: 전체 토큰 내역을 보려면 `/stats model`을 실행하세요.',
  'Model Stats For Nerds': '개발자용 모델 통계',
  'Tool Stats For Nerds': '개발자용 도구 통계',
  Metric: '지표',
  API: 'API',
  Requests: '요청',
  Errors: '오류',
  'Avg Latency': '평균 지연 시간',
  Tokens: '토큰',
  Total: '합계',
  Prompt: '프롬프트',
  Cached: '캐시됨',
  Thoughts: '사고',
  Output: '출력',
  'No API calls have been made in this session.':
    '이 세션에서는 API 호출이 없었습니다.',
  'Tool Name': '도구 이름',
  Calls: '호출',
  'Success Rate': '성공률',
  'Avg Duration': '평균 소요 시간',
  'User Decision Summary': '사용자 결정 요약',
  'Total Reviewed Suggestions:': '검토한 제안 합계:',
  ' » Accepted:': ' » 수락:',
  ' » Rejected:': ' » 거부:',
  ' » Modified:': ' » 수정:',
  ' Overall Agreement Rate:': ' 전체 동의율:',
  'No tool calls have been made in this session.':
    '이 세션에서는 도구 호출이 없었습니다.',
  'Session start time is unavailable, cannot calculate stats.':
    '세션 시작 시간을 사용할 수 없어 통계를 계산할 수 없습니다.',
  'Command Format Migration': '명령 형식 마이그레이션',
  'Found {{count}} TOML command file:':
    'TOML 명령 파일 {{count}}개를 찾았습니다:',
  'Found {{count}} TOML command files:':
    'TOML 명령 파일 {{count}}개를 찾았습니다:',
  'Current tasks': '현재 작업',
  'Background tasks': '백그라운드 작업',
  'No tasks currently running': '현재 실행 중인 작업이 없습니다',
  'No entry to show.': '표시할 항목이 없습니다.',
  'needs approval': '승인 필요',
  'Large workflow': '대규모 워크플로',
  'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).':
    '대규모 워크플로: 에이전트 {{agents}}개 예정(경고 임계값 {{cap}}).',
  'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).':
    '대규모 워크플로: 출력 토큰 ~{{tokens}}개 예상(경고 임계값 {{cap}}).',
  'rejected — edit config to re-approve':
    '거부됨 — 다시 승인하려면 구성을 편집하세요',
  'Background agent needs approval': '백그라운드 에이전트 승인 필요',
  'Approve or deny the request above': '위의 요청을 승인하거나 거부하세요',
  'from nested agent': '중첩 에이전트에서',
  'Requested by {{agent}}': '{{agent}}의 요청',
  '"{{agent}}" needs your approval. Send or clear your input to answer.':
    '"{{agent}}"이(가) 승인을 기다리고 있습니다. 입력을 보내거나 지우면 응답할 수 있습니다.',
  Running: '실행 중',
  Pausing: '일시 중지 중',
  Paused: '일시 중지됨',
  'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.':
    '일시 중지는 협력적으로 동작합니다. 진행 중인 작업은 워크플로가 일시 중지되기 전에 끝날 수 있습니다. 도구 승인을 기다리는 에이전트 호출은 실행을 이 상태로 유지하며, 승인에 응답할 때까지 활성 시간 한도에 계속 포함됩니다.',
  'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.':
    '일시 중지됨: 새 에이전트는 시작되지 않습니다. 에이전트 호출 사이의 스크립트 코드는 계속 실행됩니다. 재개하려면 p를 누르세요. /clear, /branch 및 세션 전환은 일시 중지된 실행을 취소합니다.',
  'Pause/resume was rejected; the workflow state changed. Try again.':
    '일시 중지/재개가 거부되었습니다. 워크플로 상태가 변경되었습니다. 다시 시도하세요.',
  'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.':
    '팁: `/workflows p <runId>` 또는 백그라운드 작업 + p로 협력적으로 일시 중지/재개하세요. 자세한 내용은 `/workflows <runId>`를 사용하세요.',
  Completed: '완료',
  Failed: '실패',
  Stopped: '중지됨',
  Shell: '셸',
  Monitor: '모니터',
  Command: '명령',
  Dream: '메모리 통합',
  '[dream] memory consolidation': '[dream] 메모리 통합',
  '[dream] memory consolidation (reviewing {{count}} session)':
    '[dream] 메모리 통합(세션 {{count}}개 검토 중)',
  '[dream] memory consolidation (reviewing {{count}} sessions)':
    '[dream] 메모리 통합(세션 {{count}}개 검토 중)',
  '{{count}} session': '세션 {{count}}개',
  '{{count}} sessions': '세션 {{count}}개',
  '{{count}} topic': '주제 {{count}}개',
  '{{count}} topics': '주제 {{count}}개',
  '{{count}} tokens': '토큰 {{count}}개',
  '{{count}} tool call': '도구 호출 {{count}}회',
  '{{count}} tool calls': '도구 호출 {{count}}회',
  '{{count}} event': '이벤트 {{count}}개',
  '{{count}} events': '이벤트 {{count}}개',
  '{{count}} dropped': '생략된 줄 {{count}}개',
  'pid {{pid}}': 'PID {{pid}}',
  'exit {{exitCode}}': '종료 코드 {{exitCode}}',
  'Sessions reviewing': '검토 중인 세션',
  Progress: '진행 상황',
  'Resume blocked': '재개 차단됨',
  'Working dir': '작업 디렉터리',
  'Output file': '출력 파일',
  'Topics touched ({{count}})': '다룬 주제({{count}})',
  '{{count}} more': '{{count}}개 더',
  'Lock release warning': '잠금 해제 경고',
  'Metadata write warning': '메타데이터 쓰기 경고',
  "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.":
    '다음 세션의 만료 정리에서 파일이 정리될 때까지 이후 Dream 작업은 잠긴 상태로 건너뛸 수 있습니다.',
  "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.":
    '스케줄러 게이트가 이 Dream의 타임스탬프를 확인하지 못했습니다. 다음 Dream 주기가 평소보다 일찍 다시 실행될 수 있습니다.',
  '... and {{count}} more': '... 외 {{count}}개',
  'The TOML format is deprecated. Would you like to migrate them to Markdown format?':
    'TOML 형식은 더 이상 권장되지 않습니다. Markdown 형식으로 마이그레이션할까요?',
  '(Backups will be created and original files will be preserved)':
    '(백업이 생성되고 원본 파일은 유지됩니다)',
  'Waiting for user confirmation...': '사용자 확인을 기다리는 중...',
  'Enter value...': '값 입력...',
  'Enter sensitive value...': '민감한 값 입력...',
  'Press Enter to submit, Escape to cancel':
    '제출하려면 Enter, 취소하려면 Escape를 누르세요',
  'Markdown file already exists: {{filename}}':
    'Markdown 파일이 이미 있습니다: {{filename}}',
  'TOML Command Format Deprecation Notice': 'TOML 명령 형식 지원 중단 안내',
  'Found {{count}} command file(s) in TOML format:':
    'TOML 형식의 명령 파일 {{count}}개를 찾았습니다:',
  'The TOML format for commands is being deprecated in favor of Markdown format.':
    '명령의 TOML 형식은 지원이 중단되며 Markdown 형식을 사용합니다.',
  'Markdown format is more readable and easier to edit.':
    'Markdown 형식은 더 읽기 쉽고 편집하기 쉽습니다.',
  'You can migrate these files automatically using:':
    '다음을 사용해 이 파일을 자동으로 마이그레이션할 수 있습니다:',
  'Or manually convert each file:': '또는 각 파일을 수동으로 변환하세요:',
  'TOML: prompt = "..." / description = "..."':
    'TOML: prompt = "..." / description = "..."',
  'Markdown: YAML frontmatter + content': 'Markdown: YAML 프런트매터 + 본문',
  'The migration tool will:': '마이그레이션 도구는 다음을 수행합니다:',
  'Convert TOML files to Markdown': 'TOML 파일을 Markdown으로 변환',
  'Create backups of original files': '원본 파일 백업 생성',
  'Preserve all command functionality': '모든 명령 기능 유지',
  'TOML format will continue to work for now, but migration is recommended.':
    'TOML 형식은 당분간 계속 작동하지만 마이그레이션을 권장합니다.',
  'Open extensions page in your browser':
    '브라우저에서 확장 프로그램 페이지 열기',
  'Unknown extensions source: {{source}}.':
    '알 수 없는 확장 프로그램 소스: {{source}}.',
  'Would open extensions page in your browser: {{url}} (skipped in test environment)':
    '브라우저에서 확장 프로그램 페이지를 열 예정이었습니다: {{url}} (테스트 환경에서 건너뜀)',
  'View available extensions at {{url}}':
    '{{url}}에서 사용 가능한 확장 프로그램 보기',
  'Opening extensions page in your browser: {{url}}':
    '브라우저에서 확장 프로그램 페이지를 여는 중: {{url}}',
  'Failed to open browser. Check out the extensions gallery at {{url}}':
    '브라우저를 열지 못했습니다. {{url}}에서 확장 프로그램 갤러리를 확인하세요',
  'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})':
    '{{seconds}}초 후 재시도합니다… (시도 {{attempt}}/{{maxRetries}})',
  'Press Ctrl+Y to retry': '재시도하려면 Ctrl+Y를 누르세요',
  'No failed request to retry.': '재시도할 실패한 요청이 없습니다.',
  'to retry last request': '마지막 요청 재시도',
  'to queue for the next turn': '다음 턴 대기열에 추가',
  'API key cannot be empty.': 'API 키는 비워 둘 수 없습니다.',
  'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.':
    '잘못된 API 키입니다. Coding Plan API 키는 "sk-sp-"로 시작합니다. 확인해 주세요.',
  'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.':
    '잘못된 API 키입니다. 종량제 키는 "sk-" 또는 "sk-ws-"로 시작합니다. Token Plan 키("sk-sp-")는 Token Plan 항목을 사용하세요.',
  'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.':
    '잘못된 API 키입니다. Token Plan API 키는 "sk-sp-"로 시작합니다. Token Plan 콘솔에서 생성하거나, 종량제 키는 Standard API Key 항목을 사용하세요.',
  'You can get your Coding Plan API key here':
    'Coding Plan API 키는 여기에서 받을 수 있습니다',
  'You can get your Token Plan API key here':
    'Token Plan API 키는 여기에서 받을 수 있습니다',
  'API key is stored in settings.env. You can migrate it to a .env file for better security.':
    'API 키가 settings.env에 저장되어 있습니다. 보안을 위해 .env 파일로 옮길 수 있습니다.',
  'New model configurations are available for Alibaba Cloud Coding Plan. Update now?':
    'Alibaba Cloud Coding Plan에 새 모델 구성이 있습니다. 지금 업데이트할까요?',
  'Coding Plan configuration updated successfully. New models are now available.':
    'Coding Plan 구성을 업데이트했습니다. 새 모델을 사용할 수 있습니다.',
  'Coding Plan API key not found. Please re-authenticate with Coding Plan.':
    'Coding Plan API 키를 찾을 수 없습니다. Coding Plan으로 다시 인증하세요.',
  'Failed to update Coding Plan configuration: {{message}}':
    'Coding Plan 구성 업데이트에 실패했습니다: {{message}}',
  'You can configure your API key and models in settings.json':
    'settings.json에서 API 키와 모델을 구성할 수 있습니다',
  'Refer to the documentation for setup instructions':
    '설정 방법은 문서를 참고하세요',
  'Coding Plan': 'Coding Plan',
  QwenCloud: 'QwenCloud',
  'QwenCloud · Access Method': 'QwenCloud · 접속 방식',
  'Official recommended setup: Token Plan or Standard API Key':
    '공식 권장 설정: Token Plan 또는 Standard API Key',
  'Pay-as-you-go · Connect with an existing platform API key':
    '종량제 · 기존 플랫폼 API 키로 연결',
  'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)':
    '월간 Credit 할당량 구독 · 전용 엔드포인트(개인 및 팀 에디션)',
  'China — 千问AI平台': '중국 — 千问AI平台',
  'International — QwenCloud': '국제 — QwenCloud',
  Platform: '플랫폼',
  Custom: '사용자 지정',
  'Select Region for Coding Plan': 'Coding Plan 지역 선택',
  'Choose based on where your account is registered':
    '계정이 등록된 지역에 따라 선택하세요',
  'Enter Coding Plan API Key': 'Coding Plan API 키 입력',
  'Enter Token Plan API Key': 'Token Plan API 키 입력',
  'New model configurations are available for {{region}}. Update now?':
    '{{region}}에 새 모델 구성이 있습니다. 지금 업데이트할까요?',
  '{{region}} configuration updated successfully. Model switched to "{{model}}".':
    '{{region}} 구성을 업데이트했습니다. 모델이 "{{model}}"(으)로 전환되었습니다.',
  'Context Usage': '컨텍스트 사용량',
  '% used': '% 사용',
  '% context used': '% 컨텍스트 사용',
  'Context exceeds limit! Use /compress or /clear to reduce.':
    '컨텍스트가 한도를 초과했습니다! /compress 또는 /clear로 줄이세요.',
  'No API response yet. Send a message to see actual usage.':
    '아직 API 응답이 없습니다. 메시지를 보내 실제 사용량을 확인하세요.',
  'Estimated usage, including the conversation': '대화를 포함한 예상 사용량',
  'No provider usage yet. These are local estimates, including the conversation.':
    '아직 제공자 사용량이 없습니다. 아래는 대화를 포함한 로컬 추정치입니다.',
  'Estimated pre-conversation overhead': '대화 전 예상 오버헤드',
  'Context window': '컨텍스트 창',
  tokens: '토큰',
  Used: '사용됨',
  Free: '여유',
  'Autocompact buffer': '자동 압축 버퍼',
  'Usage by category': '범주별 사용량',
  'System prompt': '시스템 프롬프트',
  'Built-in tools': '기본 제공 도구',
  'MCP tools': 'MCP 도구',
  'Instruction files': '지시 파일',
  'Auto memory': '자동 메모리',
  'Memory files': '메모리 파일',
  Skills: '스킬',
  Messages: '메시지',
  'Startup context': '시작 컨텍스트',
  Unattributed: '미분류',
  'Cached prefix': '캐시된 접두사',
  'Run /context detail for per-item breakdown.':
    '항목별 내역은 /context detail을 실행하세요.',
  'Show context window usage breakdown. Use "/context detail" for per-item breakdown.':
    '컨텍스트 창 사용량 내역을 표시합니다. 항목별 내역은 "/context detail"을 사용하세요.',
  'Save the context window for the current model.':
    '현재 모델의 컨텍스트 창을 저장합니다.',
  'body loaded': '본문 로드됨',
  memory: '메모리',
  '{{region}} configuration updated successfully.':
    '{{region}} 구성을 업데이트했습니다.',
  'Authenticated successfully with {{region}}. API key and model configs saved to settings.json.':
    '{{region}} 인증에 성공했습니다. API 키와 모델 구성이 settings.json에 저장되었습니다.',
  'Tip: Use /model to switch between available Coding Plan models.':
    '팁: /model로 사용 가능한 Coding Plan 모델을 전환할 수 있습니다.',
  'Type something...': '내용을 입력하세요...',
  Submit: '제출',
  'Submit answers': '답변 제출',
  Cancel: '취소',
  'Your answers:': '내 답변:',
  '(not answered)': '(미답변)',
  '(Recommended)': '(권장)',
  'Ready to submit your answers?': '답변을 제출할까요?',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select':
    '↑/↓: 이동 | ←/→: 탭 전환 | Enter: 선택',
  '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: 이동 | ←/→: 탭 전환 | Space: 전환 | Enter: 확인 | Esc: 취소',
  '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel':
    '↑/↓: 이동 | ←/→: 탭 전환 | Enter: 선택 | Esc: 취소',
  '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel':
    '↑/↓: 이동 | Space: 전환 | Enter: 확인 | Esc: 취소',
  '↑/↓: Navigate | Enter: Select | Esc: Cancel':
    '↑/↓: 이동 | Enter: 선택 | Esc: 취소',
  'Authenticate using Qwen OAuth': 'Qwen OAuth로 인증',
  'Authenticate using Alibaba Cloud Coding Plan':
    'Alibaba Cloud Coding Plan으로 인증',
  'Region for Coding Plan (china/global)': 'Coding Plan 지역 (china/global)',
  'API key for Coding Plan': 'Coding Plan API 키',
  'Show current authentication status': '현재 인증 상태 표시',
  'Authentication completed successfully.': '인증이 완료되었습니다.',
  'Starting Qwen OAuth authentication...': 'Qwen OAuth 인증을 시작하는 중...',
  'Successfully authenticated with Qwen OAuth.':
    'Qwen OAuth 인증에 성공했습니다.',
  'Failed to authenticate with Qwen OAuth: {{error}}':
    'Qwen OAuth 인증에 실패했습니다: {{error}}',
  'Processing Alibaba Cloud Coding Plan authentication...':
    'Alibaba Cloud Coding Plan 인증을 처리하는 중...',
  'Successfully authenticated with Alibaba Cloud Coding Plan.':
    'Alibaba Cloud Coding Plan 인증에 성공했습니다.',
  'Failed to authenticate with Coding Plan: {{error}}':
    'Coding Plan 인증에 실패했습니다: {{error}}',
  '中国 (China)': '중국 (China)',
  '阿里云百炼 (aliyun.com)': '阿里云百炼 (aliyun.com)',
  'Get or set any setting by dot-path key':
    '점 경로 키로 설정을 조회하거나 변경',
  'Invalid boolean value: "{{value}}". Use "true" or "false".':
    '잘못된 불리언 값: "{{value}}". "true" 또는 "false"를 사용하세요.',
  'Cannot toggle a number setting. Provide a value: key=<number>.':
    '숫자 설정은 전환할 수 없습니다. 값을 지정하세요: key=<number>.',
  'Invalid number value: "{{value}}".': '잘못된 숫자 값: "{{value}}".',
  'Cannot toggle a string setting. Provide a value: key=<value>.':
    '문자열 설정은 전환할 수 없습니다. 값을 지정하세요: key=<value>.',
  'Cannot toggle an enum setting. Provide one of: {{options}}.':
    '열거형 설정은 전환할 수 없습니다. 다음 중 하나를 지정하세요: {{options}}.',
  'Invalid enum value: "{{value}}". Valid values: {{options}}.':
    '잘못된 열거형 값: "{{value}}". 유효한 값: {{options}}.',
  'Setting "{{type}}" type cannot be set via /config. Edit settings.json directly.':
    '"{{type}}" 유형 설정은 /config로 변경할 수 없습니다. settings.json을 직접 편집하세요.',
  'Unsupported setting type: "{{type}}".':
    '지원하지 않는 설정 유형: "{{type}}".',
  'Available settings:': '사용 가능한 설정:',
  'Unknown setting key: "{{key}}". Did you mean "{{suggestion}}"?':
    '알 수 없는 설정 키: "{{key}}". "{{suggestion}}"을(를) 말씀하신 건가요?',
  'Unknown setting key: "{{key}}".': '알 수 없는 설정 키: "{{key}}".',
  'Failed to set "{{key}}": {{error}}':
    '"{{key}}" 설정에 실패했습니다: {{error}}',
  'Set {{key}} = {{value}}': '{{key}} = {{value}}(으)로 설정함',
  '(This setting requires a restart to take effect.)':
    '(이 설정은 다시 시작해야 적용됩니다.)',
  '(Security-sensitive setting — verify you are not exposing credentials.)':
    '(보안 민감 설정 — 자격 증명이 노출되지 않았는지 확인하세요.)',
  'Setting tools.approvalMode to "yolo" is blocked via /config for security reasons. Edit settings.json directly if you understand the risks.':
    '보안상의 이유로 /config에서 tools.approvalMode를 "yolo"로 설정할 수 없습니다. 위험을 이해했다면 settings.json을 직접 편집하세요.',
  '(empty)': '(비어 있음)',
  Global: '글로벌',
  'Alibaba Cloud (alibabacloud.com)': 'Alibaba Cloud (alibabacloud.com)',
  'Select region for Coding Plan:': 'Coding Plan 지역 선택:',
  'Enter your Coding Plan API key: ': 'Coding Plan API 키를 입력하세요: ',
  'Select authentication method:': '인증 방법 선택:',
  '\n=== Authentication Status ===\n': '\n=== 인증 상태 ===\n',
  '⚠  No authentication method configured.\n':
    '⚠  인증 방법이 구성되지 않았습니다.\n',
  'Run one of the following commands to get started:\n':
    '시작하려면 다음 명령 중 하나를 실행하세요:\n',
  '  qwen auth qwen-oauth     - Authenticate with Qwen OAuth (discontinued)':
    '  qwen auth qwen-oauth     - Qwen OAuth로 인증(지원 종료)',
  'Or simply run:': '또는 다음을 실행하세요:',
  '  qwen auth                - Interactive authentication setup\n':
    '  qwen auth                - 대화형 인증 설정\n',
  '✓ Authentication Method: Qwen OAuth': '✓ 인증 방법: Qwen OAuth',
  '  Type: Free tier (discontinued 2026-04-15)':
    '  유형: 무료 티어(2026-04-15 지원 종료)',
  '  Limit: No longer available': '  한도: 더 이상 사용할 수 없음',
  'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.':
    'Qwen OAuth 무료 티어는 2026-04-15에 종료되었습니다. /auth를 실행해 Coding Plan, OpenRouter, Fireworks AI 또는 다른 제공자로 전환하세요.',
  '✓ Authentication Method: Alibaba Cloud Coding Plan':
    '✓ 인증 방법: Alibaba Cloud Coding Plan',
  '中国 (China) - 阿里云百炼': '중국 (China) - 阿里云百炼',
  'Global - Alibaba Cloud': '글로벌 - Alibaba Cloud',
  '  Region: {{region}}': '  지역: {{region}}',
  '  Current Model: {{model}}': '  현재 모델: {{model}}',
  '  Config Version: {{version}}': '  구성 버전: {{version}}',
  '  Status: API key configured\n': '  상태: API 키 구성됨\n',
  '⚠  Authentication Method: Alibaba Cloud Coding Plan (Incomplete)':
    '⚠  인증 방법: Alibaba Cloud Coding Plan(미완료)',
  '  Issue: API key not found in environment or settings\n':
    '  문제: 환경 변수 또는 설정에서 API 키를 찾을 수 없습니다\n',
  '  Run `qwen auth coding-plan` to re-configure.\n':
    '  다시 구성하려면 `qwen auth coding-plan`을 실행하세요.\n',
  '✓ Authentication Method: {{type}}': '✓ 인증 방법: {{type}}',
  '  Status: Configured\n': '  상태: 구성됨\n',
  'Failed to check authentication status: {{error}}':
    '인증 상태 확인에 실패했습니다: {{error}}',
  'Select an option:': '옵션 선택:',
  'Raw mode not available. Please run in an interactive terminal.':
    'Raw 모드를 사용할 수 없습니다. 대화형 터미널에서 실행하세요.',
  '(Use ↑ ↓ arrows to navigate, Enter to select, Ctrl+C to exit)\n':
    '(↑ ↓ 화살표로 이동, Enter로 선택, Ctrl+C로 종료)\n',
  'Switch to plan mode or exit plan mode':
    '계획 모드로 전환하거나 계획 모드 종료',
  'Set how hard reasoning-capable models think ({{tiers}}); mapped and clamped per provider.':
    '추론 가능 모델의 사고 강도를 설정합니다({{tiers}}). 제공자별로 매핑되고 제한됩니다.',
  'Choose the output style that shapes how responses are written ({{styles}}, or a custom style name).':
    '응답 작성 방식을 결정하는 출력 스타일을 선택합니다({{styles}} 또는 사용자 지정 스타일 이름).',
  'It is saved but does not apply while this workspace is untrusted.':
    '저장되었지만 이 워크스페이스가 신뢰되지 않는 동안에는 적용되지 않습니다.',
  'Set or control a session goal': '세션 목표 설정 또는 제어',
  'Exited plan mode. Previous approval mode restored.':
    '계획 모드를 종료했습니다. 이전 승인 모드로 복원되었습니다.',
  'Enabled plan mode. The agent will analyze and plan without executing tools.':
    '계획 모드를 활성화했습니다. 에이전트는 도구를 실행하지 않고 분석과 계획만 합니다.',
  'Already in plan mode. Use "/plan exit" to exit plan mode.':
    '이미 계획 모드입니다. 계획 모드를 종료하려면 "/plan exit"을 사용하세요.',
  'Not in plan mode. Use "/plan" to enter plan mode first.':
    '계획 모드가 아닙니다. 먼저 "/plan"으로 계획 모드에 들어가세요.',
  "Set up Qwen Code's status line UI": 'Qwen Code 상태 표시줄 UI 설정',
  'Open the memory manager.': '메모리 관리자를 엽니다.',
  'Print the combined memory content the session carries.':
    '세션이 보유한 통합 메모리 내용을 출력합니다.',
  'Usage: /memory show, /memory migrate-team or /memory migrate-worktree <path>':
    '사용법: /memory show, /memory migrate-team 또는 /memory migrate-worktree <path>',
  'Hierarchical memory (QWEN.md or other context files) is loaded but content is empty.':
    '계층 메모리(QWEN.md 또는 기타 컨텍스트 파일)가 로드되었지만 내용이 비어 있습니다.',
  'No hierarchical memory (QWEN.md or other context files) is currently loaded.':
    '현재 로드된 계층 메모리(QWEN.md 또는 기타 컨텍스트 파일)가 없습니다.',
  'Loaded memory from {{count}} context file(s).\n\nCurrent combined memory content:\n```markdown\n{{content}}\n```':
    '{{count}}개의 컨텍스트 파일에서 메모리를 로드했습니다.\n\n현재 통합 메모리 내용:\n```markdown\n{{content}}\n```',
  'Current combined memory content:\n```markdown\n{{content}}\n```':
    '현재 통합 메모리 내용:\n```markdown\n{{content}}\n```',
  'Show current process memory diagnostics': '현재 프로세스 메모리 진단 표시',
  'Record a CPU profile for Chrome DevTools analysis':
    'Chrome DevTools 분석용 CPU 프로필 기록',
  'Roll back a standalone update to the previous version':
    '독립 설치 업데이트를 이전 버전으로 롤백',
  'Rollback is not available in ACP mode.':
    'ACP 모드에서는 롤백을 사용할 수 없습니다.',
  'Rollback is only available for standalone installations.':
    '롤백은 독립 설치에서만 사용할 수 있습니다.',
  'Rollback successful. Restart your terminal to use the previous version.':
    '롤백에 성공했습니다. 이전 버전을 사용하려면 터미널을 다시 시작하세요.',
  'Rollback failed:': '롤백 실패:',
  'Rollback on Windows requires manual intervention. Rename qwen-code.old to qwen-code in your installation directory.':
    'Windows에서 롤백하려면 수동 작업이 필요합니다. 설치 디렉터리에서 qwen-code.old를 qwen-code로 이름을 바꾸세요.',
  'Save a durable memory to the memory system.':
    '지속 메모리를 메모리 시스템에 저장합니다.',
  'Ask a quick side question without affecting the main conversation':
    '본 대화에 영향을 주지 않고 간단한 부가 질문하기',
  'Get a second opinion on the current conversation from a reviewer model':
    '검토 모델에게 현재 대화에 대한 두 번째 의견 받기',
  'Configure the Advisor model': 'Advisor 모델 구성',
  'Disable Advisor': 'Advisor 끄기',
  'Select Advisor Model': 'Advisor 모델 선택',
  'Advisor disabled': 'Advisor 꺼짐',
  'Advisor set to {{model}}': 'Advisor가 {{model}}(으)로 설정됨',
  'Selected Advisor model is unavailable.':
    '선택한 Advisor 모델을 사용할 수 없습니다.',
  'Advisor configuration is unavailable.': 'Advisor 구성을 사용할 수 없습니다.',
  'Consulting advisor...': 'Advisor에 문의하는 중...',
  'Advisor review failed: {{error}}': 'Advisor 검토에 실패했습니다: {{error}}',
  'No conversation context available for /advisor':
    '/advisor에 사용할 대화 컨텍스트가 없습니다',
  'No conversation context available for /btw':
    '/btw에 사용할 대화 컨텍스트가 없습니다',
  'Focus too long (max {{max}} chars)': '포커스가 너무 깁니다(최대 {{max}}자)',
  'Another operation is in progress, wait for it to complete before running /advisor':
    '다른 작업이 진행 중입니다. 완료된 후 /advisor를 실행하세요',
  'No response received.': '응답을 받지 못했습니다.',
  'No model configured.': '구성된 모델이 없습니다.',
  'Manage Arena sessions': 'Arena 세션 관리',
  'Start an Arena session with multiple models competing on the same task':
    '여러 모델이 같은 작업에서 경쟁하는 Arena 세션 시작',
  'Stop the current Arena session': '현재 Arena 세션 중지',
  'Show the current Arena session status': '현재 Arena 세션 상태 표시',
  'Select a model result and merge its diff into the current workspace':
    '모델 결과를 선택하고 해당 diff를 현재 워크스페이스에 병합',
  'No running Arena session found.': '실행 중인 Arena 세션이 없습니다.',
  'No Arena session found. Start one with /arena start.':
    'Arena 세션이 없습니다. /arena start로 시작하세요.',
  'Arena session is still running. Wait for it to complete or use /arena stop first.':
    'Arena 세션이 아직 실행 중입니다. 완료될 때까지 기다리거나 먼저 /arena stop을 사용하세요.',
  'No successful agent results to select from. All agents failed or were cancelled.':
    '선택할 성공한 에이전트 결과가 없습니다. 모든 에이전트가 실패했거나 취소되었습니다.',
  'Use /arena stop to end the session.':
    '세션을 종료하려면 /arena stop을 사용하세요.',
  'No idle agent found matching "{{name}}".':
    '"{{name}}"과(와) 일치하는 유휴 에이전트가 없습니다.',
  'Failed to apply changes from {{label}}: {{error}}':
    '{{label}}의 변경 사항을 적용하지 못했습니다: {{error}}',
  'Applied changes from {{label}} to workspace. Arena session complete.':
    '{{label}}의 변경 사항을 워크스페이스에 적용했습니다. Arena 세션이 완료되었습니다.',
  'Discard all Arena results and clean up worktrees?':
    '모든 Arena 결과를 버리고 worktree를 정리할까요?',
  'Arena results discarded. All worktrees cleaned up.':
    'Arena 결과를 버렸습니다. 모든 worktree를 정리했습니다.',
  'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.':
    'Arena는 비대화형 모드에서 지원되지 않습니다. Arena 세션을 시작하려면 대화형 모드를 사용하세요.',
  'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.':
    'Arena는 비대화형 모드에서 지원되지 않습니다. Arena 세션을 중지하려면 대화형 모드를 사용하세요.',
  'Arena is not supported in non-interactive mode.':
    'Arena는 비대화형 모드에서 지원되지 않습니다.',
  'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.':
    'Arena 세션이 있습니다. 새 세션을 시작하기 전에 /arena stop 또는 /arena select로 종료하세요.',
  'Usage: /arena start --models model1,model2 <task>':
    '사용법: /arena start --models model1,model2 <task>',
  'Models to compete (required, at least 2)': '경쟁할 모델(필수, 최소 2개)',
  'Format: authType:modelId or just modelId':
    '형식: authType:modelId 또는 modelId만',
  'Arena requires at least 2 models. Use --models model1,model2 to specify.':
    'Arena에는 모델이 최소 2개 필요합니다. --models model1,model2로 지정하세요.',
  'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}':
    'Arena가 {{count}}개 에이전트로 작업을 시작했습니다: "{{task}}"\n모델:\n{{modelList}}',
  'Arena panes are running in tmux. Attach with: `{{command}}`':
    'Arena 창이 tmux에서 실행 중입니다. 연결: `{{command}}`',
  '[{{label}}] failed: {{error}}': '[{{label}}] 실패: {{error}}',
  'Loading suggestions...': '제안을 불러오는 중...',
  'Show per-item context usage breakdown.':
    '항목별 컨텍스트 사용량 내역을 표시합니다.',
  'No compression needed.': '압축이 필요하지 않습니다.',
  'Context tokens (prompt / auto / hard): {{prompt}} / {{auto}} / {{hard}}':
    '컨텍스트 토큰(프롬프트 / 자동 / 한도): {{prompt}} / {{auto}} / {{hard}}',
  'Session duration: {{duration}}': '세션 시간: {{duration}}',
  'Prompts: {{count}}': '프롬프트: {{count}}',
  'API requests: {{count}}': 'API 요청: {{count}}',
  'Tokens — prompt: {{prompt}}, output: {{output}}':
    '토큰 — 프롬프트: {{prompt}}, 출력: {{output}}',
  'Tool calls: {{total}} ({{success}} ok, {{fail}} fail)':
    '도구 호출: {{total}}({{success}} 성공, {{fail}} 실패)',
  'Files: +{{added}} / -{{removed}} lines': '파일: +{{added}} / -{{removed}}줄',
  prompt: '프롬프트',
  output: '출력',
  cached: '캐시됨',
  'Estimated cost: ${{cost}}': '예상 비용: ${{cost}}',
  'No model usage data yet.': '아직 모델 사용 데이터가 없습니다.',
  'No tool usage data yet.': '아직 도구 사용 데이터가 없습니다.',
  Models: '모델',
  'All time': '전체 기간',
  'Last 7 days': '최근 7일',
  'Last 30 days': '최근 30일',
  'N/A': '해당 없음',
  Sessions: '세션',
  days: '일',
  Input: '입력',
  'Tool calls': '도구 호출',
  'Code changes': '코드 변경',
  Projects: '프로젝트',
  Name: '이름',
  Duration: '소요 시간',
  'Activity Heatmap': '활동 히트맵',
  'Loading stats...': '통계를 불러오는 중...',
  '↑ tabs · r to cycle dates · esc to close':
    '↑ 탭 · r로 날짜 전환 · esc로 닫기',
  Cost: '비용',
  Less: '적음',
  More: '많음',
  '(no data)': '(데이터 없음)',
  d: '일',
  h: '시간',
  m: '분',
  'tab · esc': 'tab · esc',
  'tab · r dates · ←→ month · esc': 'tab · r 날짜 · ←→ 월 · esc',
  'tab · r dates · esc': 'tab · r 날짜 · esc',
  Session: '세션',
  Activity: '활동',
  Efficiency: '효율',
  Success: '성공',
  Today: '오늘',
  'Cache Hit Rate': '캐시 적중률',
  'Tool Success': '도구 성공률',
  'Tool Leaderboard': '도구 순위',
  Time: '시간',
  Cache: '캐시',
  Latency: '지연 시간',
  'Code Impact': '코드 영향',
  'Failed to load stats. Press r to retry.':
    '통계를 불러오지 못했습니다. 다시 시도하려면 r을 누르세요.',
  net: '순증',
  streak: '연속',
  best: '최고',
  'Token Trend': '토큰 추세',
  'In/Out': '입력/출력',
  'API Requests': 'API 요청',
  'Tool Calls': '도구 호출',
  'Success rate': '성공률',
  'Code Changes': '코드 변경',
  Tool: '도구',
  reqs: '요청',
  in: '입력',
  out: '출력',
  'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.':
    '정확한 버전 업데이트에는 독립 설치가 필요합니다. 현재 설치 방법으로 버전 {{version}}을 수동 설치하세요.',
  'Check for Qwen Code updates and install if available':
    'Qwen Code 업데이트를 확인하고 있으면 설치',
  'Qwen Code update available! {{current}} → {{latest}}':
    'Qwen Code 업데이트가 있습니다! {{current}} → {{latest}}',
  'A new version of Qwen Code is available! {{current}} → {{latest}}':
    'Qwen Code 새 버전이 있습니다! {{current}} → {{latest}}',
  'Qwen Code {{version}} is up to date!':
    'Qwen Code {{version}} 버전은 최신입니다!',
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.':
    '업데이트 확인에 실패했습니다({{reason}}). 네트워크 또는 레지스트리 구성을 확인하세요.',
  'Update check skipped ({{reason}}) — run /update to retry.':
    '업데이트 확인을 건너뛰었습니다({{reason}}) — 다시 시도하려면 /update를 실행하세요.',
  'registry did not respond within {{seconds}}s':
    '레지스트리가 {{seconds}}초 안에 응답하지 않았습니다',
  'registry unreachable': '레지스트리에 연결할 수 없음',
  'registry error': '레지스트리 오류',
  'Unable to check for updates: {{reason}}':
    '업데이트를 확인할 수 없습니다: {{reason}}',
  'Update successful! The new version will be used on your next run.':
    '업데이트에 성공했습니다! 새 버전은 다음 실행 시 사용됩니다.',
  'An update is already in progress. Restart Qwen Code when it finishes.':
    '업데이트가 이미 진행 중입니다. 완료되면 Qwen Code를 다시 시작하세요.',
  'Update downloaded. It will be applied after you exit this session.':
    '업데이트를 다운로드했습니다. 이 세션을 종료하면 적용됩니다.',
  'Update failed: {{error}}': '업데이트 실패: {{error}}',
  'Downloading update...': '업데이트 다운로드 중...',
  'Update successful! Please restart Qwen Code to use the new version. Switching model providers before restarting may not work correctly.':
    '업데이트에 성공했습니다! 새 버전을 사용하려면 Qwen Code를 다시 시작하세요. 다시 시작하기 전에 모델 제공자를 전환하면 올바르게 동작하지 않을 수 있습니다.',
  'Automatic update failed. Please try updating manually.':
    '자동 업데이트에 실패했습니다. 수동으로 업데이트해 보세요.',
  'Automatic update failed: {{error}}. Re-run the installer to update manually.':
    '자동 업데이트에 실패했습니다: {{error}}. 수동으로 업데이트하려면 설치 프로그램을 다시 실행하세요.',
  'Running from a local git clone. Please update with "git pull".':
    '로컬 git 클론에서 실행 중입니다. "git pull"로 업데이트하세요.',
  'Running via npx, update not applicable.':
    'npx로 실행 중이므로 업데이트를 적용할 수 없습니다.',
  'Running via pnpx, update not applicable.':
    'pnpx로 실행 중이므로 업데이트를 적용할 수 없습니다.',
  'Running via bunx, update not applicable.':
    'bunx로 실행 중이므로 업데이트를 적용할 수 없습니다.',
  'Installed via Homebrew. Please update with "brew upgrade".':
    'Homebrew로 설치되었습니다. "brew upgrade"로 업데이트하세요.',
  "Locally installed. Please update via your project's package.json.":
    '로컬에 설치되어 있습니다. 프로젝트의 package.json을 통해 업데이트하세요.',
  'Update requires sudo. Please run:':
    '업데이트에 sudo가 필요합니다. 다음을 실행하세요:',
  'Standalone install detected. Attempting to automatically update now...':
    '독립 설치가 감지되었습니다. 지금 자동 업데이트를 시도하는 중...',
  'Standalone install detected. Please rerun the standalone installer to update:':
    '독립 설치가 감지되었습니다. 업데이트하려면 독립 설치 프로그램을 다시 실행하세요:',
  'Run the following to update:': '업데이트하려면 다음을 실행하세요:',
  'Unable to auto-update this standalone installation. Please reinstall from:':
    '이 독립 설치를 자동으로 업데이트할 수 없습니다. 다음에서 다시 설치하세요:',
  'Manual update required. Please reinstall Qwen Code.':
    '수동 업데이트가 필요합니다. Qwen Code를 다시 설치하세요.',
  'This session uses the custom sandbox image {{image}}. Update that image and restart Qwen Code.':
    '이 세션은 사용자 지정 샌드박스 이미지 {{image}}를 사용합니다. 해당 이미지를 업데이트한 뒤 Qwen Code를 다시 시작하세요.',
  'Update Qwen Code on the host, then restart the sandbox.':
    '호스트에서 Qwen Code를 업데이트한 다음 샌드박스를 다시 시작하세요.',
  'The update will be installed after you exit this session.':
    '이 세션을 종료하면 업데이트가 설치됩니다.',
  'Run /update to install the update on the host.':
    '호스트에 업데이트를 설치하려면 /update를 실행하세요.',
  'Run /update to install the update.':
    '업데이트를 설치하려면 /update를 실행하세요.',
  '⚠️ History gap: earlier conversation was lost before this point (storage interruption) and could not be recovered.':
    '⚠️ 기록 공백: 이 지점 이전의 대화가 손실되었으며(저장소 중단) 복구할 수 없습니다.',
  '{{count}} extension': '{{count}}개 확장',
  '{{count}} extensions': '{{count}}개 확장',
  '{{count}} command': '{{count}}개 명령',
  '{{count}} commands': '{{count}}개 명령',
  '{{count}} skill': '{{count}}개 스킬',
  '{{count}} skills': '{{count}}개 스킬',
  '{{count}} agent': '{{count}}개 에이전트',
  '{{count}} agents': '{{count}}개 에이전트',
  '{{count}} workflow': '{{count}}개 워크플로',
  '{{count}} workflows': '{{count}}개 워크플로',
  '{{count}} hook': '{{count}}개 훅',
  '{{count}} hooks': '{{count}}개 훅',
  '{{count}} extension MCP server': '{{count}}개 확장 MCP 서버',
  '{{count}} extension MCP servers': '{{count}}개 확장 MCP 서버',
  '{{count}} extension LSP server': '{{count}}개 확장 LSP 서버',
  '{{count}} extension LSP servers': '{{count}}개 확장 LSP 서버',
  'Reload extension changes from disk':
    '디스크에서 확장 변경 사항 다시 불러오기',
  'Reloaded extensions: {{summary}}': '확장을 다시 불러왔습니다: {{summary}}',
  'Reload failed: {{message}}': '다시 불러오기 실패: {{message}}',
  'Reload failed.': '다시 불러오기에 실패했습니다.',
  'Extensions changed on disk. Run /reload-plugins to apply updates.':
    '디스크의 확장이 변경되었습니다. 업데이트를 적용하려면 /reload-plugins를 실행하세요.',
  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.':
    '확장 콘텐츠를 새로 고치지 못했습니다: {{message}}. 업데이트를 적용하려면 /reload-plugins를 실행하세요.',
  'Failed to refresh extension content. Run /reload-plugins to apply updates.':
    '확장 콘텐츠를 새로 고치지 못했습니다. 업데이트를 적용하려면 /reload-plugins를 실행하세요.',
  'Extension reload did not complete. Run /reload-plugins to try again.':
    '확장 다시 불러오기가 완료되지 않았습니다. 다시 시도하려면 /reload-plugins를 실행하세요.',
  'Precondition check': '사전 조건 확인',
  'Precondition not met — this scheduled run was skipped.':
    '사전 조건을 충족하지 않아 이번 예약 실행을 건너뛰었습니다.',
  'The precondition check was cancelled — this scheduled run was skipped.':
    '사전 조건 확인이 취소되어 이번 예약 실행을 건너뛰었습니다.',
  'The precondition check was interrupted — this scheduled run was skipped.':
    '사전 조건 확인이 중단되어 이번 예약 실행을 건너뛰었습니다.',
  'The precondition check failed — this scheduled run was skipped.':
    '사전 조건 확인에 실패하여 이번 예약 실행을 건너뛰었습니다.',
  'Running this scheduled task in a new session: {{link}}':
    '새 세션에서 이 예약 작업을 실행하는 중: {{link}}',
  'This scheduled run could not be started: {{error}}':
    '이번 예약 실행을 시작할 수 없습니다: {{error}}',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording. See the debug log for details.':
    '쓰기 실패로 세션 기록이 중지되었습니다. 영향을 받은 세션의 새 메시지는 저장되지 않습니다. 디스크 공간과 권한을 확인한 다음 새 세션을 시작해 기록을 다시 시작하세요. 자세한 내용은 디버그 로그를 확인하세요.',
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.':
    '쓰기 실패로 세션 기록이 중지되었습니다. 영향을 받은 세션의 새 메시지는 저장되지 않습니다. 디스크 공간과 권한을 확인한 다음 `/clear`를 실행해 기록 가능한 새 세션을 시작하세요. 자세한 내용은 디버그 로그를 확인하세요.',
  'Maintain project auto-skills based on recent use.':
    '최근 사용 현황에 따라 프로젝트 자동 스킬을 관리합니다.',
  'Show project auto-skill lifecycle status.':
    '프로젝트 자동 스킬의 수명 주기 상태를 표시합니다.',
  'Run project auto-skill lifecycle maintenance.':
    '프로젝트 자동 스킬의 수명 주기 유지 관리를 실행합니다.',
  'Restore an archived project auto-skill.':
    '보관된 프로젝트 자동 스킬을 복원합니다.',
  'Auto-skill curator': '자동 스킬 관리',
  'Last run: {{time}}': '마지막 실행: {{time}}',
  'Active: {{count}}': '활성: {{count}}',
  'Stale: {{count}}': '오래됨: {{count}}',
  'Archived: {{count}}': '보관됨: {{count}}',
  'Stale skills:': '오래된 스킬:',
  'Pinned skills:': '고정된 스킬:',
  'Archived skills:': '보관된 스킬:',
  'Dry run complete.': '시험 실행이 완료되었습니다.',
  'Curator run complete.': '자동 스킬 관리 실행이 완료되었습니다.',
  'Checked: {{count}}': '확인함: {{count}}',
  'First observed: {{count}}': '처음 발견: {{count}}',
  'Marked stale: {{count}}': '오래됨으로 표시: {{count}}',
  'Reactivated: {{count}}': '다시 활성화: {{count}}',
  'Skipped archive collisions: {{count}}': '건너뛴 보관 충돌: {{count}}',
  'Archive candidates:': '보관 후보:',
  'Skipped archive collisions:': '건너뛴 보관 충돌:',
  'Skipped rename errors: {{count}}': '건너뛴 이름 변경 오류: {{count}}',
  'Skipped rename errors:': '건너뛴 이름 변경 오류:',
  '{{verb}}: {{count}}': '{{verb}} · {{count}}',
  'Would archive': '보관 예정',
  Archived: '보관됨',
  'Failed to read auto-skill curator status: {{message}}':
    '자동 스킬 관리 상태를 읽지 못했습니다: {{message}}',
  'Usage: /curator run [--dry-run]': '사용법: /curator run [--dry-run]',
  'Failed to run auto-skill curator: {{message}}':
    '자동 스킬 관리를 실행하지 못했습니다: {{message}}',
  'Usage: /curator restore <directory>': '사용법: /curator restore <directory>',
  'Restored auto-skill: {{name}}': '자동 스킬을 복원했습니다: {{name}}',
  'Failed to restore auto-skill: {{message}}':
    '자동 스킬을 복원하지 못했습니다: {{message}}',
  'Exclude an auto-skill from automatic maintenance.':
    '자동 스킬을 자동 유지 관리에서 제외합니다.',
  'Return a pinned auto-skill to automatic maintenance.':
    '고정된 자동 스킬을 자동 유지 관리 대상으로 되돌립니다.',
  'Usage: /curator pin <directory>': '사용법: /curator pin <directory>',
  'Usage: /curator unpin <directory>': '사용법: /curator unpin <directory>',
  'Pinned auto-skill: {{name}}': '자동 스킬을 고정했습니다: {{name}}',
  'Unpinned auto-skill: {{name}}': '자동 스킬 고정을 해제했습니다: {{name}}',
  'Failed to update auto-skill pin: {{message}}':
    '자동 스킬 고정 상태를 업데이트하지 못했습니다: {{message}}',
  'Auto-skill curator changes are disabled in safe mode.':
    '안전 모드에서는 자동 스킬 관리 변경이 비활성화됩니다.',
  'Auto-skill curator changes are only available in trusted workspaces. Trust this folder via `/trust` and try again.':
    '자동 스킬 관리 변경은 신뢰된 워크스페이스에서만 사용할 수 있습니다. `/trust`로 이 폴더를 신뢰한 다음 다시 시도하세요.',
  'Kept model as {{model}}': '모델을 {{model}} 그대로 유지했습니다',
  'Review messages held from other Qwen Code sessions (accept | deny), and manage trusted controllers (controllers | revoke)':
    '다른 Qwen Code 세션에서 보류된 메시지를 검토하고(accept | deny), 신뢰된 컨트롤러를 관리합니다(controllers | revoke)',
  'Create a git commit with an AI-drafted message':
    'AI가 작성한 메시지로 git 커밋을 만듭니다',
  'Could not request an authorization link. Please try signing in again.':
    '인증 링크를 요청할 수 없습니다. 다시 로그인해 보세요.',
  'Could not complete authorization. Please try signing in again.':
    '인증을 완료할 수 없습니다. 다시 로그인해 보세요.',
  'Could not read or save Qwen credentials. Check local file permissions and disk space.':
    'Qwen 자격 증명을 읽거나 저장할 수 없습니다. 로컬 파일 권한과 디스크 공간을 확인하세요.',
  'Could not refresh your Qwen session. Please try again.':
    'Qwen 세션을 새로 고칠 수 없습니다. 다시 시도하세요.',
  'You are signed out locally, but the remote session could not be revoked.':
    '로컬에서는 로그아웃되었지만 원격 세션을 취소할 수 없습니다.',
  'Could not remove local Qwen credentials. Check local file permissions.':
    '로컬 Qwen 자격 증명을 제거할 수 없습니다. 로컬 파일 권한을 확인하세요.',
  'Authorization or access was denied.': '인증 또는 액세스가 거부되었습니다.',
  'Too many requests. Please try again later.':
    '요청이 너무 많습니다. 나중에 다시 시도하세요.',
  'The network request failed or timed out.':
    '네트워크 요청이 실패했거나 시간이 초과되었습니다.',
  'The service returned an invalid response.':
    '서비스가 잘못된 응답을 반환했습니다.',
  'Model: {{model}} · Run /usage to see your plan usage':
    '모델: {{model}} · 요금제 사용량을 보려면 /usage를 실행하세요',
  'Type your request, or /usage': '요청을 입력하거나 /usage를 입력하세요',
  'Try:': '시도:',
  'Open Qwen subscription plans': 'Qwen 구독 요금제 열기',
  'Could not open your browser. Visit {{url}}':
    '브라우저를 열 수 없습니다. {{url}} 주소를 방문하세요',
  'Qwen subscription plans: {{url}}': 'Qwen 구독 요금제: {{url}}',
  'Sign out of your Qwen account': 'Qwen 계정에서 로그아웃',
  'This connection does not require /logout. Use /auth to switch model providers.':
    '이 연결에는 /logout이 필요하지 않습니다. 모델 제공자를 전환하려면 /auth를 사용하세요.',
  'This command is only available with Qwen Subscription login. Use /auth to sign in to Qwen Subscription.':
    '이 명령은 Qwen 구독 로그인에서만 사용할 수 있습니다. Qwen 구독에 로그인하려면 /auth를 사용하세요.',
  'Wait for the current response to finish before signing out.':
    '로그아웃하기 전에 현재 응답이 끝날 때까지 기다리세요.',
  'You are signed out, but the saved authentication selection could not be cleared.':
    '로그아웃되었지만 저장된 인증 선택을 지울 수 없습니다.',
  'Signed out of Qwen. Use /auth to sign in with another account.':
    'Qwen에서 로그아웃했습니다. 다른 계정으로 로그인하려면 /auth를 사용하세요.',
  'Tip: Run /usage to see your plan usage.':
    '팁: 요금제 사용량을 보려면 /usage를 실행하세요.',
  'Copied to clipboard': '클립보드에 복사됨',
  'Copy failed': '복사 실패',
  '(API error: {{error}})': '(API 오류: {{error}})',
  'API error': 'API 오류',
  '{{reason}} · retrying in {{seconds}}s · attempt {{attempt}}/{{max}}':
    '{{reason}} · {{seconds}}초 후 재시도 · 시도 {{attempt}}/{{max}}',
  '←/→ browse earlier answers': '←/→ 이전 답변 탐색',
  'c copy': 'c 복사',
  'x clear history': 'x 기록 지우기',
  'Tip: Use /btw to ask a quick side question without interrupting the current work':
    '팁: 현재 작업을 중단하지 않고 짧은 추가 질문을 하려면 /btw를 사용하세요',
  '(The model tried to call {{tool}} instead of answering directly. Try rephrasing or ask in the main conversation.)':
    '(모델이 직접 답하는 대신 {{tool}} 도구를 호출하려고 했습니다. 표현을 바꾸거나 기본 대화에서 질문하세요.)',
  'Usage: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]':
    '사용법: /hooks [list | doctor | disable <target|--broken|--all> | enable <target|--all> | remove <target> [--scope <scope>]]',
  'There is no active hook system to reload. Changes to hook settings take effect after restarting this session.':
    '다시 불러올 활성 훅 시스템이 없습니다. 훅 설정 변경은 이 세션을 다시 시작한 후에 적용됩니다.',
  'The all-hooks switch is saved, but its value is read when a session is initialized; restart this session to apply it.':
    '모든 훅 스위치는 저장되었지만, 값은 세션이 초기화될 때 읽힙니다. 적용하려면 이 세션을 다시 시작하세요.',
  'Settings could not be read; the previous hooks are still active.':
    '설정을 읽을 수 없습니다. 이전 훅이 계속 활성 상태입니다.',
  'System settings could not be read ({{paths}}); hooks from them are unchanged, and other hook edits were applied.':
    '시스템 설정을 읽을 수 없습니다({{paths}}). 해당 설정의 훅은 변경되지 않았고, 다른 훅 편집은 적용되었습니다.',
  'Settings written to {{scope}} could not be reloaded.':
    '{{scope}}에 기록된 설정을 다시 불러올 수 없습니다.',
  'Workspace settings are not active here; use --scope user.':
    '여기서는 워크스페이스 설정이 활성 상태가 아닙니다. --scope user를 사용하세요.',
  'No {{event}} hooks are configured in {{scope}} settings.':
    '{{scope}} 설정에 {{event}} 훅이 구성되어 있지 않습니다.',
  'The {{event}} definition no longer exists.':
    '{{event}} 정의가 더 이상 존재하지 않습니다.',
  'Already disabled in user settings: {{key}}.':
    '사용자 설정에서 이미 비활성화됨: {{key}}.',
  'All {{count}} broken hook(s) are already disabled in user settings.':
    '손상된 훅 {{count}}개가 모두 사용자 설정에서 이미 비활성화되어 있습니다.',
  'No matching entry for {{key}} was found in hooks.disabled.':
    'hooks.disabled에서 {{key}} 일치 항목을 찾지 못했습니다.',
  'Kept the name entry {{name}} in hooks.disabled: another hook still uses it.':
    'hooks.disabled의 이름 항목 {{name}} 유지: 다른 훅이 아직 사용 중입니다.',
  'The same hook is still defined in system settings and keeps running; that file is administrator-owned.':
    '같은 훅이 시스템 설정에 계속 정의되어 실행됩니다. 해당 파일은 관리자 소유입니다.',
  'Remove: /hooks remove {{target}}': '제거: /hooks remove {{target}}',
  'Per-hook switches persist settings; they do not guarantee an immediate live-session change.':
    '훅별 스위치는 설정을 저장합니다. 실행 중인 세션에 즉시 반영된다고 보장하지는 않습니다.',
  'A target is required.': '대상이 필요합니다.',
  'System hooks live in an administrator-owned settings file and cannot be removed here.':
    '시스템 훅은 관리자 소유 설정 파일에 있으며 여기서는 제거할 수 없습니다.',
  'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.':
    '전체 키가 이 범위의 여러 훅 정의와 일치합니다. 고유한 훅 이름으로 제거하거나 settings.json을 편집하세요.',
  'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.':
    '전체 키가 범위마다 다른 훅 정의와 일치합니다. --scope user 또는 --scope workspace를 지정하거나, 고유한 훅 이름으로 제거하세요.',
  'Removed {{key}} from {{scope}} settings.':
    '{{scope}} 설정에서 {{key}} 항목을 제거했습니다.',
  '"{{target}}" matches more than one hook: {{candidates}}':
    '"{{target}}" 대상이 둘 이상의 훅과 일치합니다: {{candidates}}',
  'No hook matches "{{target}}".': '"{{target}}"에 일치하는 훅이 없습니다.',
  'Hooks health: {{total}} configured, {{broken}} broken, {{warning}} warning(s).':
    '훅 상태: 구성됨 {{total}}개, 손상 {{broken}}개, 경고 {{warning}}개.',
  'No hook problems found.': '훅 문제가 발견되지 않았습니다.',
  'Disable: /hooks disable {{key}}': '비활성화: /hooks disable {{key}}',
  'Disable every broken hook: /hooks disable --broken':
    '손상된 훅을 모두 비활성화: /hooks disable --broken',
  'No broken hooks found.': '손상된 훅이 없습니다.',
  'Disabled {{count}} broken hook(s) in user settings.':
    '사용자 설정에서 손상된 훅 {{count}}개를 비활성화했습니다.',
  'A target is required, or use --broken or --all.':
    '대상을 지정하거나 --broken 또는 --all을 사용하세요.',
  'Added {{key}} to hooks.disabled in user settings.':
    '사용자 설정의 hooks.disabled에 {{key}} 항목을 추가했습니다.',
  'disableAllHooks set to false in user settings.':
    '사용자 설정에서 disableAllHooks를 false로 설정했습니다.',
  'Another scope overrides disableAllHooks with false.':
    '다른 범위가 disableAllHooks를 false로 재정의합니다.',
  'disableAllHooks set to true in user settings.':
    '사용자 설정에서 disableAllHooks를 true로 설정했습니다.',
  'Another scope still sets disableAllHooks: true.':
    '다른 범위가 여전히 disableAllHooks: true를 설정합니다.',
  'A target is required, or use --all.':
    '대상을 지정하거나 --all을 사용하세요.',
  'Still disabled by hooks.disabled in: {{scopes}}.':
    '다음 범위의 hooks.disabled에 의해 계속 비활성화됨: {{scopes}}.',
  'Failed to update hooks: {{error}}':
    '훅을 업데이트하지 못했습니다: {{error}}',
  'Hook definitions reloaded.': '훅 정의를 다시 불러왔습니다.',
  'Hooks were saved, but reloading failed: {{error}}':
    '훅은 저장되었지만 다시 불러오기에 실패했습니다: {{error}}',
  'Session hooks cannot be toggled: they are registered for this session only.':
    '세션 훅은 전환할 수 없습니다. 이 세션에만 등록되어 있습니다.',
  'Hook enabled in {{scopes}} settings.':
    '{{scopes}} 설정에서 훅을 활성화했습니다.',
  'Hook disabled in {{scopes}} settings.':
    '{{scopes}} 설정에서 훅을 비활성화했습니다.',
  'Changed hooks.disabled in {{scopes}} settings.':
    '{{scopes}} 설정의 hooks.disabled를 변경했습니다.',
  'All hooks are disabled by disableAllHooks.':
    'disableAllHooks에 의해 모든 훅이 비활성화되어 있습니다.',
  'Workspace is untrusted: its hooks are listed but do not run.':
    '워크스페이스가 신뢰되지 않습니다. 해당 훅은 목록에 표시되지만 실행되지 않습니다.',
  'All hooks are still disabled by disableAllHooks: true.':
    '모든 훅이 여전히 disableAllHooks: true에 의해 비활성화되어 있습니다.',
  'Failed to toggle hook: {{error}}': '훅을 전환하지 못했습니다: {{error}}',
  'disabled (hooks.disabled)': '비활성화됨 (hooks.disabled)',
  'disabled (enabled: false)': '비활성화됨 (enabled: false)',
  'Project hook settings are not available in this session.':
    '이 세션에서는 프로젝트 훅 설정을 사용할 수 없습니다.',
  'This hook is disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    '이 훅은 확장 정의의 "enabled": false로 비활성화되어 있습니다. 다시 활성화하려면 확장 훅 파일을 편집하세요.',
  'This hook is disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    '이 훅은 정의의 "enabled": false로 비활성화되어 있습니다. 다시 활성화하려면 settings.json을 편집하세요.',
  'Still disabled by "enabled": false in its extension definition; edit the extension hooks file to re-enable it.':
    '확장 정의의 "enabled": false로 계속 비활성화되어 있습니다. 다시 활성화하려면 확장 훅 파일을 편집하세요.',
  'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.':
    '정의의 "enabled": false로 계속 비활성화되어 있습니다. 다시 활성화하려면 settings.json을 편집하세요.',
  'Space or d to toggle · Enter to select · Esc to go back':
    'Space 또는 d로 전환 · Enter로 선택 · Esc로 돌아가기',
  'Press Space or d to toggle this hook.':
    '이 훅을 전환하려면 Space 또는 d를 누르세요.',
  'Space or d to toggle · Esc to go back':
    'Space 또는 d로 전환 · Esc로 돌아가기',
  'To add or modify hooks, edit settings.json directly or ask Qwen Code.':
    '훅을 추가하거나 수정하려면 settings.json을 직접 편집하거나 Qwen Code에 요청하세요.',
  'Memories are advisory context, not enforced rules. Use /permissions for rules that must be enforced.':
    '메모리는 참고용 맥락이며 강제 규칙이 아닙니다. 반드시 적용해야 하는 규칙에는 /permissions를 사용하세요.',
  'advisory context only; use /permissions for enforced rules':
    '참고용 맥락만 해당; 강제 규칙에는 /permissions 사용',
  'PR dependency set: {{delivery}} → {{upstream}}':
    'PR 종속성 설정됨: {{delivery}} → {{upstream}}',
  'PR dependency cleared: {{delivery}}': 'PR 종속성 지워짐: {{delivery}}',
  'PR dependencies are supported only for GitHub HTTPS pull request URLs.':
    'PR 종속성은 GitHub HTTPS pull request URL만 지원합니다.',
  'A PR cannot depend on itself.': 'PR은 자기 자신에 종속될 수 없습니다.',
  'Cannot set a dependency on a review or verify PR.':
    '리뷰 또는 검증 PR에는 종속성을 설정할 수 없습니다.',
  'Multiple bindings match PR #{{number}}; cannot choose a dependency target.':
    'PR #{{number}}에 여러 바인딩이 일치하여 종속 대상으로 선택할 수 없습니다.',
  'Failed to update PR dependency: {{message}}':
    'PR 종속성 업데이트 실패: {{message}}',
  'PR dependency conflict. Refresh with /pr before retrying.':
    'PR 종속성이 충돌합니다. /pr 명령으로 새로 고친 후 다시 시도하세요.',
  'Failed to update PR dependency.': 'PR 종속성 업데이트 실패.',
};
