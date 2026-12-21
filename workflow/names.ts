export const stepNames = {
  topStories(today: string): string {
    return `fetch Hacker News top stories for ${today}`
  },
  storyContent(story: Story): string {
    return `fetch story content ${story.id}`
  },
  storySummary(story: Story): string {
    return `summarize story ${story.id} v2`
  },
  audioSegment(provider: string, index: number): string {
    return `synthesize audio segment ${provider} ${index + 1}`
  },
  // 整期分段的最终选用结果（Colab 引擎或兜底引擎）
  audioSegments(provider: string): string {
    return `synthesize audio segments ${provider}`
  },
  generatePodcastScript: 'generate podcast script',
  generateBlogArticle: 'generate blog article',
  generateIntro: 'generate podcast intro',
  annotatePronunciation: 'annotate pronunciation',
  mergeAudioSegments: 'merge audio segments v2',
  saveEpisodeContent: 'save episode content v2',
} as const
