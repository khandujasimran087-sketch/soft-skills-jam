'use strict';
// Default content and configuration for a new session.

const ACTIVITY_ORDER = ['icebreaker', 'story', 'challenge', 'final'];

const ACTIVITY_META = {
  lobby: {
    title: 'Welcome',
    emoji: '👋',
    instructions: 'Open the participant link on your phone or in another tab and enter your name.',
  },
  icebreaker: {
    title: 'Icebreakers',
    emoji: '🧊',
    instructions: 'Tap “I’ll go!” to volunteer. When it’s your turn you get your own question: first time to think, then time to answer.',
  },
  story: {
    title: 'Story Chain',
    emoji: '📖',
    instructions: 'Group A nominates storytellers. Each storyteller picks up where the last one stopped and adds the next part.',
  },
  challenge: {
    title: '60-Second Challenge',
    emoji: '⏱️',
    instructions: 'Group B nominates speakers. Get a topic, speak for 60 seconds: make your point, give an example, wrap it up.',
  },
  final: {
    title: 'Final Round',
    emoji: '🎤',
    instructions: 'Everyone who hasn’t spoken yet gets the mic: a quick question, a moment to think, then your answer.',
  },
  wrapup: {
    title: 'That’s a wrap!',
    emoji: '🎉',
    instructions: 'Thanks for being part of today.',
  },
};

// Celebration shown when an activity is ended.
const END_MESSAGES = {
  icebreaker: { text: 'You showed up. Now you get to decide who goes next.', sub: 'Icebreakers complete' },
  story: { text: 'What a story! 📖', sub: 'Story Chain complete — up next: the 60-Second Challenge' },
  challenge: { text: 'Clear, confident, brilliant. ⏱️', sub: '60-Second Challenge complete — final round next' },
  final: { text: 'Every voice counts. Thank you! 🎤', sub: 'Final Round complete' },
};

// One question per speaker, revealed only when their turn starts.
const ICEBREAKER_PROMPTS = [
  'If your personality were a food, what would it be?',
  'If you could instantly become an expert in something, what would you choose?',
  "If you could borrow one person's brain for a day, whose would it be?",
  'What is a small thing that always makes you smile?',
  'If you could have dinner with any fictional character, who would it be?',
  'What is one skill you would love to learn this year?',
  'If your life had a theme song, what would it be?',
  'What is the best piece of advice you have ever received?',
  'If you could live in any city for a month, where would you go?',
  'What is something you are secretly really good at?',
  'If you could switch lives with an animal for a day, which one would you pick?',
  'What is a movie or show you could watch again and again?',
  'If you started a small business tomorrow, what would it sell?',
  'What is one thing that always gets you through a bad day?',
  'If you could master any language instantly, which would it be?',
];

const STORY_PROMPT = 'You wake up one morning and discover that everyone in the world can hear your thoughts…';

// Story Chain: one combined 60-second turn, and an instruction for each stage of the story.
const STORY_TIME_NOTE = '60 seconds to think and continue the story. Your time includes both thinking and speaking, so keep the story moving!';
const STORY_STAGES = {
  build: { label: 'Build the story', short: 'Build on what was said and move the story forward.', text: "Continue the story. Build on what the previous speaker said, introduce something interesting, and help the story move forward. Don't start a completely new story." },
  twist: { label: 'Add a twist', short: 'Surprise us, but keep it connected to the story.', text: 'The story needs a twist! Introduce an unexpected event or revelation that changes what we thought was happening. Make it surprising, but keep it connected to the story.' },
  toward: { label: 'Head towards the ending', short: 'Start steering the story towards its ending.', text: "Start bringing the story towards its ending. Connect the events so far, address the main conflict, and introduce something that can lead naturally to a conclusion. Don't open up too many new storylines." },
  conclude: { label: 'Conclude the story', short: 'Wrap it up and give the story a proper ending.', text: 'Bring the story to a satisfying conclusion. Resolve the main conflict, connect the important details, and give the story an ending. Make sure the story actually finishes by your turn.' },
};

// Winners intermission shown on the Presentation Screen after every activity.
const INTERMISSION_SECONDS = 30;
const INTERMISSION_MESSAGES = [
  'That was fun! 🎉',
  'Time to decide our winners!',
  'Who do you think stood out? Share your guesses in the chat while we finalise the results.',
  'Stay tuned. The winners are coming up next!',
];

const FINAL_PROMPTS = [
  'What is one tiny thing that instantly improves your day?',
  "If you could add one subject to every school's curriculum, what would it be?",
  'What is something people take too seriously?',
  'If your week had a title, what would it be?',
  'What is one opinion you have that might surprise people?',
  "What is something you would love to try if you weren't afraid of looking silly?",
  'If you could give everyone one free skill, what would it be?',
  'What is one thing that makes an ordinary day memorable?',
];

const TOPICS = {
  'Everyday life': [
    'Why mornings should start later.',
    "A small habit that can change someone's day.",
    'Is being busy the same as being productive?',
    'Why everyone should learn to cook one meal.',
    'The case for doing nothing sometimes.',
    'Why punctuality matters.',
    'One everyday inconvenience I would eliminate.',
    'A skill everyone should learn before turning 25.',
  ],
  Imagination: [
    'If animals could talk, which animal would be the rudest?',
    'If I could invent a new festival.',
    'If I had to live in a fictional world.',
    'A completely unnecessary invention I would love.',
    'If my life had a pause button.',
    'If I could swap lives with a fictional character.',
    'If everyone had a personal theme song.',
    'If I could introduce one new rule to the world.',
  ],
  'Personal growth': [
    'Something I changed my mind about.',
    'Why failure can be useful.',
    'A piece of advice I disagree with.',
    'What confidence actually means to me.',
    'One skill I want to improve and why.',
    'Why asking questions is underrated.',
    'The difference between comfort and happiness.',
    'Something I wish I had learned earlier.',
  ],
  Communication: [
    'What makes someone a good listener?',
    'Why misunderstandings happen.',
    'How to disagree without making it personal.',
    'The most underrated communication skill.',
    'Why first impressions can be misleading.',
    'What makes a story memorable?',
    'Why silence can be useful in a conversation.',
    'How to make a nervous person feel comfortable.',
  ],
  'Work and society': [
    'Should schools teach practical life skills?',
    'Is social media making us more connected?',
    'What makes a great teammate?',
    'Why curiosity matters at work.',
    'Is competition always helpful?',
    'One thing I would change about college.',
    'Why feedback can be uncomfortable but useful.',
    'What makes a workplace a good place to learn?',
  ],
};

const JUDGING = {
  criteria: ['Clarity', 'Confidence', 'Relevance to the topic', 'Structure and coherence'],
  max: 5,
};

function defaultConfig(key) {
  switch (key) {
    case 'icebreaker':
      return {
        target: 15,
        prompts: ICEBREAKER_PROMPTS.slice(),
        currentPrompt: 0,
        prepSeconds: 45,
        timerSeconds: 50,
        groupASize: 10,
        groupBSize: 5,
      };
    case 'story':
      return { target: 10, prompt: STORY_PROMPT, nominationLimit: 1, approveNominations: false, timerSeconds: 60, prepSeconds: 0 };
    case 'challenge':
      return { target: 5, nominationLimit: 1, approveNominations: false, timerSeconds: 60, prepSeconds: 60, categories: Object.keys(TOPICS), currentTopicId: null };
    case 'final':
      return { target: 0, prompts: FINAL_PROMPTS.slice(), currentPrompt: 0, prepSeconds: 30, timerSeconds: 60 };
    default:
      return {};
  }
}

module.exports = {
  STORY_TIME_NOTE,
  STORY_STAGES,
  INTERMISSION_SECONDS,
  INTERMISSION_MESSAGES,
  ACTIVITY_ORDER,
  ACTIVITY_META,
  END_MESSAGES,
  ICEBREAKER_PROMPTS,
  STORY_PROMPT,
  FINAL_PROMPTS,
  TOPICS,
  JUDGING,
  defaultConfig,
};
