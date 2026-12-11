import { PasscodeGate } from './components/PasscodeGate.js';
import { matchRoute, usePathname } from './lib/router.js';
import { HostDashboard } from './pages/HostDashboard.js';
import { HostLiveStage } from './pages/HostLiveStage.js';
import { NotFound } from './pages/NotFound.js';
import { PlayerArena } from './pages/PlayerArena.js';
import { PlayerJoin } from './pages/PlayerJoin.js';
import { QuizEditorPage } from './pages/QuizEditor.js';

export function App() {
  const pathname = usePathname();
  const route = matchRoute(pathname);

  switch (route.name) {
    case 'host_dashboard':
      return (
        <PasscodeGate>
          <HostDashboard />
        </PasscodeGate>
      );
    case 'quiz_new':
      return (
        <PasscodeGate>
          <QuizEditorPage />
        </PasscodeGate>
      );
    case 'quiz_edit':
      return (
        <PasscodeGate>
          <QuizEditorPage quizId={route.id} />
        </PasscodeGate>
      );
    case 'host_live':
      return <HostLiveStage roomCode={route.code} />;
    case 'player_join':
      return <PlayerJoin initialCode={route.code} />;
    case 'player_arena':
      return <PlayerArena roomCode={route.code} />;
    case 'not_found':
      return <NotFound />;
  }
}
