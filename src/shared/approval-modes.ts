export type ApprovalMode = 'always' | 'once' | 'never';
export type ApprovalModeSetting = ApprovalMode | 'default';

export type ApprovalModeAction = {
  action: string;
  title: string;
  app: string;
  slug: string;
  mode: ApprovalModeSetting;
  effective: ApprovalModeSetting;
  asked: number;
  lastAsked: string | null;
};

export type ApprovalModesView = {
  defaultMode: ApprovalModeSetting;
  actions: ApprovalModeAction[];
};
