import type { Organization, Project, User } from "@agentx/protocol";
import { useEffect, useState } from "react";
import { useAuthStore } from "../../stores/authStore.ts";
import { useNavStore } from "../../stores/navStore.ts";
import { useSlotStore } from "../../stores/slotStore.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs.tsx";
import { PluginsSettingsView } from "./PluginsSettingsView.tsx";
import { PreferencesTab } from "./PreferencesTab.tsx";

export interface AccountSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  user: User | null;
  organization?: Organization;
  project?: Project;
  initialTab?: string;
  onSignOut: () => void | Promise<void>;
}

export function AccountSettingsDialog({
  open,
  onOpenChange,
  user,
  organization,
  project,
  initialTab = "account",
  onSignOut,
}: AccountSettingsDialogProps) {
  const token = useAuthStore((s) => s.token);
  const orgId = useAuthStore((s) => s.orgId);
  const projectId = useNavStore((s) => s.projectId);
  const settingsSections = useSlotStore((s) => s.slots["settings.sections"]);
  const [activeTab, setActiveTab] = useState(initialTab);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Account &amp; Workspace Settings</DialogTitle>
          <DialogDescription>
            Manage your preferences, installed plugins, and plugin settings sections.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={setActiveTab}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <TabsList className="w-full justify-start overflow-x-auto">
            <TabsTrigger value="account" className="flex-none text-xs">
              Account &amp; Preferences
            </TabsTrigger>
            <TabsTrigger value="plugins" className="flex-none text-xs">
              Plugins
            </TabsTrigger>
            {settingsSections.map((section) => (
              <TabsTrigger
                key={`${section.pluginId}:${section.id}`}
                value={`section:${section.id}`}
                className="flex-none text-xs"
              >
                {section.label}
              </TabsTrigger>
            ))}
          </TabsList>

          <TabsContent value="account" className="min-h-0 flex-1 overflow-y-auto pt-3">
            <PreferencesTab
              user={user}
              organization={organization}
              project={project}
              onSignOut={async () => {
                onOpenChange(false);
                await onSignOut();
              }}
            />
          </TabsContent>

          <TabsContent value="plugins" className="min-h-0 flex-1 overflow-y-auto pt-3">
            <PluginsSettingsView showSections={false} />
          </TabsContent>

          {settingsSections.map((section) => {
            const SectionComponent = section.component;
            return (
              <TabsContent
                key={`${section.pluginId}:${section.id}`}
                value={`section:${section.id}`}
                data-testid={`settings-section-${section.id}`}
                className="min-h-0 flex-1 overflow-y-auto pt-3"
              >
                <SectionComponent
                  token={token}
                  orgId={orgId}
                  projectId={projectId}
                  {...(section.props ?? {})}
                />
              </TabsContent>
            );
          })}
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
