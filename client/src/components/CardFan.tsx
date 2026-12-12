/** Decorative aces shared by the entry screen and lobby. */
export default function CardFan() {
  return <div className="card-fan" aria-hidden="true">
    {['♣', '♦', '♠', '♥'].map(suit => (
      <div key={suit}><span>A<br />{suit}</span><b>{suit}</b><span>A<br />{suit}</span></div>
    ))}
  </div>;
}
