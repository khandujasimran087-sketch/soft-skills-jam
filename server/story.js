'use strict';
// Story Chain: which part of the story a speaker tells, from their place in the order.

const STAGES = {
  open: {
    title: 'Start the story',
    text: 'Start the story. Set the scene, introduce the main character or situation, and leave something for the next speaker to build on.',
  },
  build: {
    title: 'Build the story',
    text: 'Continue the story. Build on what the previous speaker said, introduce something interesting, and help the story move forward. Don’t start a completely new story.',
  },
  twist: {
    title: 'Add a twist',
    text: 'The story needs a twist! Introduce an unexpected event or revelation that changes what we thought was happening. Make it surprising, but keep it connected to the story.',
  },
  turn: {
    title: 'Head towards the ending',
    text: 'Start bringing the story towards its ending. Connect the events so far, address the main conflict, and introduce something that can lead naturally to a conclusion. Don’t open up too many new storylines.',
  },
  resolve: {
    title: 'Begin the ending',
    text: 'Bring the story to a satisfying conclusion. Show how the main conflict gets resolved.',
  },
  tie: {
    title: 'Tie it together',
    text: 'Bring the story to a satisfying conclusion. Develop the resolution and connect the loose ends.',
  },
  end: {
    title: 'Finish the story',
    text: 'Bring the story to a satisfying conclusion. Resolve the main conflict, connect the important details, and give the story an ending. Make sure the story actually finishes with your turn.',
  },
};

// The 10-speaker plan is 3 build, 3 twist, 1 turn, 3 conclude. Other sizes keep those proportions.
function storyStage(position, total) {
  const n = Math.max(1, position);
  const t = Math.max(n, total);
  if (n === 1) return 'open';
  if (n === t) return 'end';
  if (n <= Math.round(t * 0.3)) return 'build';
  if (n <= Math.round(t * 0.6)) return 'twist';
  const turnEnds = Math.round(t * 0.7);
  if (n <= turnEnds) return 'turn';
  return n === turnEnds + 1 ? 'resolve' : 'tie';
}

function storyGuide(position, total) {
  const t = Math.max(position, total);
  const key = storyStage(position, t);
  return { position, total: t, stage: key, ...STAGES[key] };
}

module.exports = { storyStage, storyGuide };
