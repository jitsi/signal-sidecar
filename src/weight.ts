// HAProxy weight (as a percentage) for a node with currentParticipants out of
// participantMax: the share of capacity still free, in steps of 5%, never below 1%.
// for example 1000 of 5000 gives 80, 2500 of 5000 gives 50.
export function participantWeight(currentParticipants: number, participantMax: number): number {
    const usedPercent = Math.floor((currentParticipants * 100) / participantMax);
    return Math.max(1, Math.round((100 - usedPercent) / 5) * 5);
}
