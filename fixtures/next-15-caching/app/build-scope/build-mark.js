'use client';

import { useState } from 'react';

export default function BuildMark() {
	const [clicks, setClicks] = useState(0);
	return <button onClick={() => setClicks(clicks + 1)}>BUILD_MARK_A {clicks}</button>;
}
