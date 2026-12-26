/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';

type ModelDialogPersistScope = 'workspace' | 'user';

interface UseModelCommandReturn {
  isModelDialogOpen: boolean;
  isFastModelMode: boolean;
  isAdvisorModelMode: boolean;
  isVoiceModelMode: boolean;
  isVisionModelMode: boolean;
  isCompactionModelMode: boolean;
  isImageModelMode: boolean;
  isVideoModelMode: boolean;
  modelDialogPersistScope: ModelDialogPersistScope | undefined;
  openModelDialog: (options?: {
    fastModelMode?: boolean;
    advisorModelMode?: boolean;
    voiceModelMode?: boolean;
    visionModelMode?: boolean;
    compactionModelMode?: boolean;
    imageModelMode?: boolean;
    videoModelMode?: boolean;
    persistScope?: ModelDialogPersistScope;
  }) => void;
  closeModelDialog: () => void;
}

export const useModelCommand = (): UseModelCommandReturn => {
  const [isModelDialogOpen, setIsModelDialogOpen] = useState(false);
  const [isFastModelMode, setIsFastModelMode] = useState(false);
  const [isAdvisorModelMode, setIsAdvisorModelMode] = useState(false);
  const [isVoiceModelMode, setIsVoiceModelMode] = useState(false);
  const [isVisionModelMode, setIsVisionModelMode] = useState(false);
  const [isCompactionModelMode, setIsCompactionModelMode] = useState(false);
  const [isVideoModelMode, setIsVideoModelMode] = useState(false);
  const [isImageModelMode, setIsImageModelMode] = useState(false);
  const [modelDialogPersistScope, setModelDialogPersistScope] = useState<
    ModelDialogPersistScope | undefined
  >(undefined);

  const openModelDialog = useCallback(
    (options?: {
      fastModelMode?: boolean;
      advisorModelMode?: boolean;
      voiceModelMode?: boolean;
      visionModelMode?: boolean;
      compactionModelMode?: boolean;
      imageModelMode?: boolean;
      videoModelMode?: boolean;
      persistScope?: ModelDialogPersistScope;
    }) => {
      const advisorModelMode = options?.advisorModelMode ?? false;
      const voiceModelMode = options?.voiceModelMode ?? false;
      const visionModelMode = options?.visionModelMode ?? false;
      const compactionModelMode = options?.compactionModelMode ?? false;
      const generationMode =
        options?.imageModelMode || options?.videoModelMode || false;
      // Modes are mutually exclusive; a specialized mode suppresses fast mode.
      setIsFastModelMode(
        voiceModelMode ||
          visionModelMode ||
          compactionModelMode ||
          generationMode ||
          advisorModelMode
          ? false
          : (options?.fastModelMode ?? false),
      );
      setIsAdvisorModelMode(
        voiceModelMode ||
          visionModelMode ||
          compactionModelMode ||
          generationMode
          ? false
          : advisorModelMode,
      );
      setIsVoiceModelMode(
        advisorModelMode ||
          visionModelMode ||
          compactionModelMode ||
          generationMode
          ? false
          : voiceModelMode,
      );
      setIsVisionModelMode(
        advisorModelMode || compactionModelMode || generationMode
          ? false
          : visionModelMode,
      );
      setIsCompactionModelMode(
        advisorModelMode || generationMode ? false : compactionModelMode,
      );
      setIsVideoModelMode(Boolean(options?.videoModelMode));
      setIsImageModelMode(Boolean(options?.imageModelMode));
      setModelDialogPersistScope(options?.persistScope);
      setIsModelDialogOpen(true);
    },
    [],
  );

  const closeModelDialog = useCallback(() => {
    setIsModelDialogOpen(false);
    setIsFastModelMode(false);
    setIsAdvisorModelMode(false);
    setIsVoiceModelMode(false);
    setIsVisionModelMode(false);
    setIsCompactionModelMode(false);
    setIsVideoModelMode(false);
    setIsImageModelMode(false);
    setModelDialogPersistScope(undefined);
  }, []);

  return {
    isModelDialogOpen,
    isFastModelMode,
    isAdvisorModelMode,
    isVoiceModelMode,
    isVisionModelMode,
    isCompactionModelMode,
    isImageModelMode,
    isVideoModelMode,
    modelDialogPersistScope,
    openModelDialog,
    closeModelDialog,
  };
};
