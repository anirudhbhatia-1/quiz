import { PasscodeGate } from './components/PasscodeGate.js';
import { matchRoute, usePathname } from './lib/router.js';
import { HostDashboard } from './pages/HostDashboard.js';
import { NotFound } from './pages/NotFound.js';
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
    case 'player_join':
    case 'player_arena':
      return (
        <main className="min-h-screen flex items-center justify-center p-6">
          <h1 className="text-xl font-bold text-white">Loading stage...</h1>
        </main>
      );
    case 'not_found':
      return <NotFound />;
  }
}
