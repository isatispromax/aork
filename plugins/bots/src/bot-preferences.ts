import { z } from 'zod';

export const preferencesSchema = z.strictObject({
  confirmAgentSwitch: z.boolean(),
  sortBy: z.enum(['manual', 'smart', 'recent', 'name']),
  hidePausedBots: z.boolean(),
  hideSleepingBots: z.boolean(),
  hideSleepingWorkers: z.boolean(),
});
export type BotPreferences = z.infer<typeof preferencesSchema>;
export const defaultPreferences: BotPreferences = {
  confirmAgentSwitch: true, sortBy: 'manual', hidePausedBots: false, hideSleepingBots: false, hideSleepingWorkers: false,
};

const notifications = z.strictObject({
  muted: z.boolean(), needsPermission: z.boolean(), taskComplete: z.boolean(), couldNotFinish: z.boolean(),
});
export type BotNotifications = z.infer<typeof notifications>;
export const defaultNotifications: BotNotifications = {
  muted: false, needsPermission: true, taskComplete: true, couldNotFinish: true,
};

export const avatarOutfits = ['none', 'tie', 'detective', 'hard-hat', 'reviewer', 'night-shift', 'artist', 'scientist', 'party', 'security'] as const;
export type AvatarOutfit = (typeof avatarOutfits)[number];
export const avatarColors = ['#b3dbf4', '#ffffff', '#c9b8e8', '#f4c4cf', '#f8cfa8', '#f6e3a1', '#c5dfb5', '#b5e3d8', '#8fa3b8', '#3a3f4b', '#1f2126'] as const;
export const staleChoices = [3, 5, 7, 14, 'never'] as const;
export const maxSkillSources = 20;
export const botPreferenceFields = {
  avatarColor: z.string().regex(/^#[0-9a-f]{6}$/).optional(),
  avatarOutfit: z.enum(avatarOutfits).optional(),
  skillWorkspaceIds: z.array(z.uuid()).max(maxSkillSources).refine(ids => new Set(ids).size === ids.length).optional(),
  notifications: notifications.optional(),
  itemsStale: z.literal(staleChoices).optional(),
};
const preferenceFields = z.strictObject(botPreferenceFields);
type BotFields = z.infer<typeof preferenceFields>;

declare module './types.js' {
  interface Bot extends BotFields {}
  interface BotsOverview { preferences?: BotPreferences }
}
