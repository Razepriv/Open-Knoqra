import { Button } from '@knoqra/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { relativeTime } from '../../lib/format';
import { type ConnectedApp, loadConnectedApps, revokeConnectedApp } from '../../lib/oauth-connect';
import { FormAlert } from '../form-alert';
import { useToast } from '../use-toast';
import { SettingsSection } from './section';

const connectedAppsKey = ['connected-apps'] as const;

/**
 * The AI apps (Claude Code, ChatGPT, Codex, any MCP client) this person has let into a workspace.
 * Removing one cuts it off at once: the API checks the approval on every request.
 */
export function ConnectedAppsSection() {
  const queryClient = useQueryClient();
  const { show } = useToast();
  const apps = useQuery({ queryKey: connectedAppsKey, queryFn: loadConnectedApps });
  const revoke = useMutation({
    mutationFn: revokeConnectedApp,
    onSuccess: async () => {
      show('App removed.');
      await queryClient.invalidateQueries({ queryKey: connectedAppsKey });
    },
  });
  return (
    <SettingsSection
      id="connected-apps"
      title="Connected apps"
      description="AI apps you let work in KNOQRA for you. They can do only what you approved, and never place calls or send messages."
    >
      {apps.isError ? (
        <FormAlert message="Could not load your connected apps." />
      ) : apps.isPending ? (
        <p className="text-[14px] text-[color:var(--muted)]">Loading…</p>
      ) : apps.data.length === 0 ? (
        <p className="text-[14px] text-[color:var(--muted)] leading-relaxed">
          No apps connected. Add KNOQRA as an MCP server in your AI app and sign in when it asks.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {apps.data.map((app: ConnectedApp) => (
            <li
              key={app.id}
              className="flex items-center gap-3 rounded-[18px] bg-[color:var(--cell)] px-4 py-3 [box-shadow:var(--cellShadow)]"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate font-medium text-[15px]">{app.name}</span>
                <span className="text-[13px] text-[color:var(--muted)]">
                  Connected {relativeTime(app.createdAt)}
                </span>
              </div>
              <Button
                variant="danger"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(app.id)}
                aria-label={`Remove ${app.name}`}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {revoke.isError ? <FormAlert message="Could not remove that app. Try again." /> : null}
    </SettingsSection>
  );
}
