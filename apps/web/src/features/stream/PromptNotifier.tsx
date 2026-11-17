import { useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { useStream } from './stream.tsx';

/** Tells the person about a new question even when they are on the list. */
export function PromptNotifier() {
  const { lastPrompt } = useStream();
  const navigate = useNavigate();

  useEffect(() => {
    if (!lastPrompt) return;
    if (window.location.pathname.includes(`/s/${lastPrompt.sessionId}`)) return;
    const project = lastPrompt.project === '.' ? 'the workspace' : lastPrompt.project;
    toast(`${lastPrompt.prompt.kind === 'permission' ? 'Claude needs approval' : 'Claude asks a question'}`, {
      id: `prompt-${lastPrompt.prompt.id}`,
      description: `${project}: ${lastPrompt.prompt.text}`,
      duration: 15_000,
      action: {
        label: 'Open',
        onClick: () => void navigate({ to: '/s/$sessionId', params: { sessionId: lastPrompt.sessionId } }),
      },
    });
  }, [lastPrompt, navigate]);

  return null;
}
