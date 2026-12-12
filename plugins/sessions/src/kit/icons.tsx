/** The kit's glyphs. Unless marked "drawn here" they are deepseek-harness's ui-primitives icon
 * artwork (MIT, Copyright (c) 2026 DeepSeek), inlined: outline icons on a 16px grid with a
 * one-pixel stroke (1.3px for Medium) that keeps its width at any size, coloured by `currentColor`.
 * Each keeps its artwork's own viewBox; a dsh glyph is named where the export differs from it. */
import css from './icons.module.css';

export interface IconProps { size?: number | undefined; className?: string | undefined }

export function ChevronDownIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="1 1 14 14" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6" stroke="currentColor" />
  </svg>;
}

export function ChevronUpIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="1 1 14 14" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M12 10L8.70711 6.70711C8.31658 6.31658 7.68342 6.31658 7.29289 6.70711L4 10" stroke="currentColor" />
  </svg>;
}

export function ChevronRightIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="1 1 14 14" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M6 12L9.29289 8.70711C9.68342 8.31658 9.68342 7.68342 9.29289 7.29289L6 4" stroke="currentColor" />
  </svg>;
}

export function ChevronLeftIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="1 1 14 14" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M10 4L6.70711 7.29289C6.31658 7.68342 6.31658 8.31658 6.70711 8.70711L10 12" stroke="currentColor" />
  </svg>;
}

export function CheckIcon({ size = 14, className, label }: IconProps & { label?: string | undefined }) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
    <path vectorEffect="non-scaling-stroke" d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4" stroke="currentColor" />
  </svg>;
}

export function PlusIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1.3} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M8 2V14" stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M2 8H14" stroke="currentColor" />
  </svg>;
}

export function CloseIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M2.5 2.5L13.5 13.5" stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M13.5 2.5L2.5 13.5" stroke="currentColor" />
  </svg>;
}

/** A magnifier (dsh `search-outline`): search, and a file search. */
export function SearchIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M6.58727 11.8586C9.55061 11.8586 11.9529 9.45637 11.9529 6.49304C11.9529 3.5297 9.55061 1.12744 6.58727 1.12744C3.62394 1.12744 1.22168 3.5297 1.22168 6.49304C1.22168 9.45637 3.62394 11.8586 6.58727 11.8586Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M10.2991 10.3933L14.7783 14.8725" stroke="currentColor" />
  </svg>;
}

export function FolderCloseIcon({ size = 16, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M1.50439 3.11059C1.50439 2.55831 1.95211 2.1106 2.50439 2.1106H5.43389C5.67773 2.1106 5.91318 2.19969 6.09593 2.36113L7.71649 3.79265C7.89924 3.95409 8.1347 4.04319 8.3785 4.04319H13.4958C14.0481 4.04319 14.4958 4.4909 14.4958 5.04319V12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894H2.50439C1.95211 13.8894 1.50439 13.4417 1.50439 12.8894V4.04319V3.11059Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M3.63501 7.66614H12.3647" stroke="currentColor" />
  </svg>;
}

/** The filled open folder (dsh `folder-open`), as the Workspace browser draws it. */
export function FolderOpenIcon({ size = 16, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path d="M2.55912 7.93683C2.67584 7.49906 3.0723 7.19446 3.52536 7.19446H13.6491C14.3061 7.19446 14.7846 7.81725 14.6153 8.45209L13.4411 12.856C13.3244 13.2938 12.9279 13.5984 12.4748 13.5984H2.35113C1.69411 13.5984 1.21562 12.9756 1.38489 12.3407L2.55912 7.93683Z" fill="currentColor" opacity={0.16} />
    <path d="M13.6491 6.69446C14.6346 6.69453 15.3522 7.62895 15.0983 8.58118L13.9245 12.9845C13.7494 13.6412 13.1539 14.0988 12.4743 14.0988H2.35126C1.36574 14.0988 0.648153 13.1643 0.902044 12.212L2.07587 7.80774C2.25102 7.15128 2.84567 6.69455 3.52509 6.69446H13.6491ZM3.52509 7.69446C3.29865 7.69455 3.10004 7.84674 3.04169 8.06555L1.86786 12.4698C1.78345 12.7872 2.02285 13.0988 2.35126 13.0988H12.4743C12.7007 13.0988 12.8992 12.9463 12.9577 12.7277L14.1325 8.32336C14.2171 8.00598 13.9776 7.69453 13.6491 7.69446H3.52509Z" fill="currentColor" />
    <path d="M4.7666 1.90137C5.13227 1.90144 5.48571 2.03525 5.75977 2.27734L7.27246 3.61328C7.36379 3.69382 7.48174 3.73828 7.60352 3.73828H12.3994C13.2276 3.73841 13.8993 4.41005 13.8994 5.23828V6.7168C13.8183 6.70327 13.735 6.69436 13.6494 6.69434H12.8994V5.23828C12.8993 4.96233 12.6754 4.73841 12.3994 4.73828H7.60352C7.23781 4.73828 6.88446 4.60438 6.61035 4.3623L5.09766 3.02637C5.00636 2.94576 4.88838 2.90144 4.7666 2.90137H2.0498C1.77366 2.90137 1.5498 3.12523 1.5498 3.40137V9.78223L0.902344 12.2119C0.648452 13.1642 1.36604 14.0986 2.35156 14.0986H2.0498C1.2214 14.0986 0.549838 13.427 0.549805 12.5986V3.40137C0.549805 2.57294 1.22138 1.90137 2.0498 1.90137H4.7666Z" fill="currentColor" />
  </svg>;
}

/** A taiji disc with a counter-rotating outer arc when active (drawn here). */
export function TaijiIcon({ size = 14, className, active = false, activityIndicator = false }: IconProps & {
  active?: boolean;
  activityIndicator?: boolean;
}) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round"
    aria-hidden="true" data-think-icon={activityIndicator ? undefined : active ? 'active' : ''}
    data-activity-indicator={activityIndicator ? 'taiji' : undefined}>
    {active && <>
      <circle cx="8" cy="8" r="7" strokeOpacity=".24" />
      <path data-aork-orbit="outer" d="M8 1a7 7 0 0 1 7 7" />
    </>}
    <g data-aork-orbit={active ? 'inner' : undefined}>
      <circle className={css.taijiGround} cx="8" cy="8" r="5" />
      <path d="M8 3a5 5 0 0 1 0 10 2.5 2.5 0 0 0 0-5 2.5 2.5 0 0 1 0-5Z" fill="currentColor" stroke="none" />
      <circle className={css.taijiGround} cx="8" cy="5.5" r="1" stroke="none" />
      <circle cx="8" cy="10.5" r="1" fill="currentColor" stroke="none" />
    </g>
  </svg>;
}

/** Three linked nodes (dsh `agent-preset-outline`): an Agent type. */
export function AgentIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path d="M6.51867 12.3282C7.29816 12.6011 8.16475 12.6514 9.02269 12.4216C9.57879 12.2726 10.0784 12.0185 10.5087 11.6888C10.7819 12.0555 11.1606 12.3304 11.5913 12.4805C10.9688 13.029 10.2149 13.4478 9.35911 13.6771C8.13946 14.0038 6.90632 13.8971 5.82126 13.4533C6.15821 13.1562 6.4021 12.7652 6.51867 12.3282ZM9.17629 2.89409C11.1101 3.34433 12.739 4.81872 13.2889 6.87043C13.4219 7.3665 13.4811 7.8649 13.4774 8.35466C13.0924 8.13213 12.6422 8.01837 12.1741 8.05276L12.1711 8.05257C12.1539 7.77199 12.109 7.48889 12.0334 7.20684C11.6363 5.72533 10.5048 4.6372 9.13549 4.22844C9.25559 3.87667 9.29214 3.49087 9.22309 3.09892C9.2108 3.02922 9.19451 2.96108 9.17629 2.89409ZM4.7311 3.89107L4.78302 4.11879C4.87648 4.4488 5.04146 4.74263 5.25579 4.98896C3.98078 6.01355 3.35848 7.72904 3.8089 9.41059C3.81828 9.44559 3.82866 9.48025 3.83885 9.51479C3.38217 9.61268 2.98548 9.84137 2.68107 10.1556C2.63414 10.022 2.5897 9.88632 2.55244 9.74726C1.93301 7.43489 2.86717 5.07173 4.71504 3.76697L4.7311 3.89107Z" fill="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M7.99136 5.28105C8.87501 5.28105 9.59136 4.56471 9.59136 3.68105C9.59136 2.7974 8.87501 2.08105 7.99136 2.08105C7.1077 2.08105 6.39136 2.7974 6.39136 3.68105C6.39136 4.56471 7.1077 5.28105 7.99136 5.28105Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M3.94009 12.9417C4.82374 12.9417 5.54009 12.2254 5.54009 11.3417C5.54009 10.458 4.82374 9.7417 3.94009 9.7417C3.05643 9.7417 2.34009 10.458 2.34009 11.3417C2.34009 12.2254 3.05643 12.9417 3.94009 12.9417Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M12.0851 12.9417C12.9688 12.9417 13.6851 12.2254 13.6851 11.3417C13.6851 10.458 12.9688 9.7417 12.0851 9.7417C11.2015 9.7417 10.4851 10.458 10.4851 11.3417C10.4851 12.2254 11.2015 12.9417 12.0851 12.9417Z" stroke="currentColor" />
  </svg>;
}

export function ChecklistIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M3.75 6.25C4.7165 6.25 5.5 5.4665 5.5 4.5C5.5 3.5335 4.7165 2.75 3.75 2.75C2.7835 2.75 2 3.5335 2 4.5C2 5.4665 2.7835 6.25 3.75 6.25Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M7.5 4.5H13.5" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M3.75 13.25C4.7165 13.25 5.5 12.4665 5.5 11.5C5.5 10.5335 4.7165 9.75 3.75 9.75C2.7835 9.75 2 10.5335 2 11.5C2 12.4665 2.7835 13.25 3.75 13.25Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M7.5 11.5H13.5" stroke="currentColor" />
  </svg>;
}

export function QuestionIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M5.75 6.69646C5.75 6.29865 5.88196 5.90976 6.12919 5.57899C6.37643 5.24821 6.72783 4.99041 7.13896 4.83817C7.5501 4.68593 8.0025 4.6461 8.43895 4.72371C8.87541 4.80132 9.27632 4.99289 9.59099 5.27419C9.90566 5.55549 10.12 5.91388 10.2068 6.30406C10.2936 6.69423 10.249 7.09866 10.0787 7.4662C9.90843 7.83373 9.62004 8.14787 9.25003 8.36889C9.19476 8.4019 9.13803 8.43262 9.08004 8.46099C8.52566 8.73217 8 9.20817 8 9.82532" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M8 10.7416V11.7416" stroke="currentColor" />
  </svg>;
}

export function WarningIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M8 4.29199V9.79199" stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M8 10.708V11.708" stroke="currentColor" />
  </svg>;
}

/** A document with text lines (dsh `browse-outline`): a file read. */
export function ReadIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M4.9375 5.90295H11.0625" stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M4.9375 9.02991H8.27841" stroke="currentColor" />
    <path d="M12.5 1.32617C13.3039 1.32617 14 1.95171 14 2.77637V13.2246C13.9996 14.0489 13.3036 14.6738 12.5 14.6738H3.5C2.69637 14.6738 2.00042 14.0489 2 13.2246V2.77637C2 1.95171 2.69613 1.32617 3.5 1.32617H12.5ZM3.5 2.32617C3.1993 2.32617 3 2.55186 3 2.77637V13.2246C3.00044 13.4489 3.19963 13.6738 3.5 13.6738H12.5C12.8004 13.6738 12.9996 13.4489 13 13.2246V2.77637C13 2.55186 12.8007 2.32617 12.5 2.32617H3.5Z" fill="currentColor" />
  </svg>;
}

export function EditIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M8.85596 2.19971H4.19971C3.09514 2.19971 2.19971 3.09514 2.19971 4.19971V11.8003C2.19971 12.9049 3.09514 13.8003 4.19971 13.8003H11.8003C12.9049 13.8003 13.8003 12.9049 13.8003 11.8003V7.89893" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M7.7849 8.23878L13.888 2.13574" stroke="currentColor" />
  </svg>;
}

/** A prompt and an underscore (dsh `api-outline`): a shell command. */
export function CodeIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M2 3L7 8L2 13" stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M9 13H14" stroke="currentColor" />
  </svg>;
}

export function GlobeIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M7.99986 14.0887C11.3626 14.0887 14.0886 11.3627 14.0886 7.99998C14.0886 4.63727 11.3626 1.91125 7.99986 1.91125C4.63715 1.91125 1.91113 4.63727 1.91113 7.99998C1.91113 11.3627 4.63715 14.0887 7.99986 14.0887Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M2.34619 8H13.6538" stroke="currentColor" strokeLinecap="square" />
    <path vectorEffect="non-scaling-stroke" d="M7.99976 14.0889C9.23509 14.0889 10.1743 11.3629 10.1743 8.00006C10.1743 4.63739 9.23509 1.91138 7.99976 1.91138" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M7.99973 14.0889C6.76445 14.0889 5.8252 11.3629 5.8252 8.00006C5.8252 4.63739 6.76445 1.91138 7.99973 1.91138" stroke="currentColor" />
  </svg>;
}

export function SparkleIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M5.875 3C5.875 6.33333 7.54167 8 10.875 8C7.54167 8 5.875 9.66667 5.875 13C5.875 9.66667 4.20833 8 0.875 8C4.20833 8 5.875 6.33333 5.875 3Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M12.375 1.55823C12.375 3.39156 13.2917 4.30823 15.125 4.30823C13.2917 4.30823 12.375 5.22489 12.375 7.05823C12.375 5.22489 11.4583 4.30823 9.625 4.30823C11.4583 4.30823 12.375 3.39156 12.375 1.55823Z" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M12.375 10.4418C12.375 11.7751 13.0417 12.4418 14.375 12.4418C13.0417 12.4418 12.375 13.1084 12.375 14.4418C12.375 13.1084 11.7083 12.4418 10.375 12.4418C11.7083 12.4418 12.375 11.7751 12.375 10.4418Z" stroke="currentColor" />
  </svg>;
}

export function InspectIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M4.67398 4.25061L1.36094 7.86484C1.29085 7.9413 1.29085 8.05866 1.36094 8.13513L4.67398 11.7494" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M11.3262 4.25061L14.6392 7.86484C14.7093 7.9413 14.7093 8.05866 14.6392 8.13513L11.3262 11.7494" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M9.56222 3.62573L6.43774 12.3743" stroke="currentColor" />
  </svg>;
}

/** The filled pushpin (dsh `pin-fill`), the trailing marker of a pinned row. */
export function PinIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M9.96976 1.70572L13.1554 3.93629L10.9019 8.12317L11.5158 11.605L10.7192 12.7427L2.52767 7.00693L3.3243 5.86922L6.80612 5.25528L9.96976 1.70572Z" fill="currentColor" stroke="currentColor" strokeLinejoin="round" />
    <path d="M6.05285 9.47511C6.27284 9.16094 6.70586 9.08458 7.02003 9.30457C7.3342 9.52455 7.41055 9.95757 7.19057 10.2717L3.98587 14.4708L3.21223 13.9291L6.05285 9.47511Z" fill="currentColor" />
  </svg>;
}

export function EllipsisIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path d="M3 9C3.55228 9 4 8.55228 4 8C4 7.44772 3.55228 7 3 7C2.44772 7 2 7.44772 2 8C2 8.55228 2.44772 9 3 9Z" fill="currentColor" />
    <path d="M8 9C8.55228 9 9 8.55228 9 8C9 7.44772 8.55228 7 8 7C7.44772 7 7 7.44772 7 8C7 8.55228 7.44772 9 8 9Z" fill="currentColor" />
    <path d="M13 9C13.5523 9 14 8.55228 14 8C14 7.44772 13.5523 7 13 7C12.4477 7 12 7.44772 12 8C12 8.55228 12.4477 9 13 9Z" fill="currentColor" />
  </svg>;
}

export function CopyIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <rect vectorEffect="non-scaling-stroke" x={1.52075} y={4.07373} width={10.3932} height={10.3932} rx={2} stroke="currentColor" />
    <path d="M11.9792 1.53296C13.36 1.53296 14.4792 2.65225 14.4792 4.03296V9.42847C14.4792 10.3756 13.9521 11.1987 13.1755 11.6228V10.3298C13.3652 10.0787 13.4792 9.7674 13.4792 9.42847V4.03296C13.4792 3.20453 12.8077 2.53296 11.9792 2.53296H6.58374C6.27966 2.53301 5.99684 2.6235 5.7605 2.77905H4.42358C4.85652 2.03463 5.66056 1.53304 6.58374 1.53296H11.9792Z" fill="currentColor" />
  </svg>;
}

/** The four below were asked for as Aork glyphs, but dsh ships them, so its artwork is used. */
export function ClockIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <circle vectorEffect="non-scaling-stroke" cx={8} cy={8} r={6.5} stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M8 4V8.5L11 10" stroke="currentColor" />
  </svg>;
}

export function RefreshIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M14.4999 1.5V5.1H10.8999" stroke="currentColor" />
  </svg>;
}

export function SlidersIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d="M1.5 5H8.5M11.5 5H14.5M1.5 11H4.5M7.5 11H14.5" stroke="currentColor" /><circle vectorEffect="non-scaling-stroke" cx={10} cy={5} r={1.5} stroke="currentColor" />
    <circle vectorEffect="non-scaling-stroke" cx={6} cy={11} r={1.5} stroke="currentColor" />
  </svg>;
}

export function CircleCheckIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <circle vectorEffect="non-scaling-stroke" cx={8} cy={8} r={6.5} stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M4.5 8L7 10.5L11.5 6" stroke="currentColor" strokeLinejoin="round" />
  </svg>;
}

/** A straight up arrow (dsh `send-outline`): Send. The other two are the same arrow turned a quarter and a half turn. */
export function ArrowUpIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path d="M6.97211 1.94476C7.55785 1.35914 8.50767 1.35919 9.09343 1.94476L13.921 6.77228L13.2138 7.47939L8.38632 2.65187C8.19108 2.45682 7.87443 2.45677 7.67922 2.65187L2.74397 7.58711L2.03687 6.88L6.97211 1.94476Z" fill="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M7.97571 14.5732L8.02421 2.34139" stroke="currentColor" />
  </svg>;
}

export function ArrowRightIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path d="M14.05524 6.97211C14.64086 7.55785 14.64081 8.50767 14.05524 9.09343L9.22772 13.921L8.52061 13.2138L13.34813 8.38632C13.54318 8.19108 13.54323 7.87443 13.34813 7.67922L8.41289 2.74397L9.12 2.03687L14.05524 6.97211Z" fill="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M1.4268 7.97571L13.65861 8.02421" stroke="currentColor" />
  </svg>;
}

export function ArrowDownIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <path d="M9.02789 14.05524C8.44215 14.64086 7.49233 14.64081 6.90657 14.05524L2.079 9.22772L2.7862 8.52061L7.61368 13.34813C7.80892 13.54318 8.12557 13.54323 8.32078 13.34813L13.25603 8.41289L13.96313 9.12L9.02789 14.05524Z" fill="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M8.02429 1.4268L7.97579 13.65861" stroke="currentColor" />
  </svg>;
}

/** A filled rounded square: Stop. Drawn here. */
export function StopIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <rect x={3} y={3} width={10} height={10} rx={3} fill="currentColor" />
  </svg>;
}

/** A plain ring on the same circle as `CircleCheckIcon`: a step not yet reached. Drawn here. */
export function CircleIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <circle vectorEffect="non-scaling-stroke" cx={8} cy={8} r={6.5} stroke="currentColor" />
  </svg>;
}

/** A terminal window: prompt chevron and cursor. Drawn here. */
export function TerminalIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <rect vectorEffect="non-scaling-stroke" x={1.5} y={2.5} width={13} height={11} rx={2} stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M4.5 6L6.5 8L4.5 10" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M8.5 10.5H11.5" stroke="currentColor" />
  </svg>;
}

/** A small robot face, for Agent types. Drawn here. */
export function BotIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <rect vectorEffect="non-scaling-stroke" x={2.5} y={5.5} width={11} height={8} rx={2.5} stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M8 5.5V3" stroke="currentColor" />
    <circle cx={8} cy={2.25} r={0.75} fill="currentColor" /><circle cx={5.75} cy={9.25} r={0.9} fill="currentColor" /><circle cx={10.25} cy={9.25} r={0.9} fill="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M6 11.5H10" stroke="currentColor" />
  </svg>;
}

/** A key: round bow, shaft, two teeth. Drawn here. */
export function KeyIcon({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true">
    <circle vectorEffect="non-scaling-stroke" cx={5.5} cy={10.5} r={3} stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M7.62132 8.37868L13.5 2.5" stroke="currentColor" />
    <path vectorEffect="non-scaling-stroke" d="M10.5 5.5L12 7" stroke="currentColor" /><path vectorEffect="non-scaling-stroke" d="M12.5 3.5L14 5" stroke="currentColor" />
  </svg>;
}
