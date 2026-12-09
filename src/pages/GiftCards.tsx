import Footer from "../components/Footer";
import Navbar from "../components/Navbar";
import { giftCardLinks } from "../config/giftCards";
import logo from "../assets/photos/bellaVitaLogo.png";
import diningImage from "../assets/photos/about/aboutHero.jpg";
import "../assets/styles/GiftCards/GiftCards.css";

export default function GiftCards() {
  return (
    <>
      <Navbar />
      <main className="gift-cards-page">
        <section className="gift-cards-intro" aria-labelledby="gift-cards-title">
          <div className="gift-cards-copy">
            <p className="gift-cards-eyebrow">Bella Vita Gift Cards</p>
            <h1 id="gift-cards-title">A little taste of the good life.</h1>
            <p className="gift-cards-description">
              Good food, great company, and a night to remember. Treat someone
              special to Bella Vita with an eGift card.
            </p>
            <a className="gift-cards-button" href={giftCardLinks.purchase}>
              Buy a gift card
            </a>
            <p className="gift-cards-note">
              Continue to Toast to choose your gift card and complete your purchase.
            </p>
          </div>
          <div
            className="gift-cards-artwork"
            style={{ backgroundImage: `linear-gradient(rgba(0, 0, 0, .35), rgba(0, 0, 0, .55)), url(${diningImage})` }}
            aria-hidden="true"
          >
            <div className="gift-cards-preview">
              <img src={logo} alt="" />
              <span>Gift Card</span>
            </div>
          </div>
        </section>

        <section className="gift-cards-balance" aria-labelledby="gift-cards-balance-title">
          <div>
            <h2 id="gift-cards-balance-title">Already have a gift card?</h2>
            <p>Look up your Bella Vita gift card balance on Toast before your next visit.</p>
          </div>
          <a className="gift-cards-button gift-cards-button--outline" href={giftCardLinks.lookup}>
            Check gift card balance
          </a>
        </section>
      </main>
      <Footer />
    </>
  );
}
