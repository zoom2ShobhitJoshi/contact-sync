import {FileText, Film, Image, Mic} from 'lucide-react';
import type {MediaKind} from '@shared/types';

const ICONS = {photos: Image, videos: Film, documents: FileText, audio: Mic};

export function KindIcon({kind}: {kind: MediaKind}) {
  const Icon = ICONS[kind];
  return <Icon size={20} aria-label={kind} />;
}
