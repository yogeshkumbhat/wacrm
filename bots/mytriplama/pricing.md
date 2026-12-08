# Sri Lanka indicative prices (what the bot may quote)

Worked out on 2026-12-07 from `mytriplama/data/rates/sri-lanka-hotels-and-rates.xlsx`
(net B2B rates, Wise 17 Nov 2026: 1 USD = 94.85 INR). These are **estimates** the bot
gives as a range; the travel expert sends the final quote after checking live rates.

Basis: 8 nights / 9 days, 2 adults sharing one double room, half board, private car
with driver. Infant under 2 sharing parents' room: usually only a cot charge.

| Line | Comfort (3-4★) | Classic (4★) | Premium (5★) | From the sheet |
|---|---|---|---|---|
| Hotel per night, HB, double, incl. VAT | ~₹9,000 | ~₹15,000 | ~₹30,000 | Comfort: Dream Lodge Kandy 7,114 + 18% VAT, Lagoon Bentota 8,062. Classic: South Lake Ahangama 10,908 to South Beach 15,650, Blackpool N'Eliya 17,073. Premium: Villa Bentota 28k to 41k (festive), Galle Face BB 13-15k + USD 30 peak |
| 8 nights hotels | ₹72,000 | ₹1,20,000 | ₹2,40,000 | |
| Car + driver, 9 days | ₹65,000 | ₹65,000 | ₹65,000 | Malkey written estimate 6N/7D sedan ₹42,090 incl. VAT for 810 km; this route is ~1,100 km |
| SIM, water, sundries | ₹3,000 | ₹3,000 | ₹3,000 | |
| **Net per couple** | ₹1,40,000 | ₹1,88,000 | ₹3,08,000 | |
| **Net per person** | ₹70,000 | ₹94,000 | ₹1,54,000 | |
| + 15% margin (owner's call, change here) | ₹80,500 | ₹1,08,000 | ₹1,77,000 | |
| **Range the bot quotes, per person** | **₹75,000 to ₹90,000** | **₹1,00,000 to ₹1,25,000** | **₹1,60,000 to ₹2,10,000** | top of range for 23 Dec to 5 Jan |

Rules the bot follows: always "approx", always "per person, 2 sharing", always lists the
exclusions (flights, visa, entry and safari fees), says Christmas and New Year sit at the
top of the range, and that 4 or more travellers pay less per person because the car is
shared. Shorter trips: about ₹8,000 (Comfort), ₹11,000 (Classic), ₹19,000 (Premium) less
per person per night removed.

Gaps: no B2B rates yet for Yala/Hambantota or Mirissa, or for the exact hotels named in the
itinerary; transport is a published rate, not B2B. Replace these numbers when those arrive.

## Children (added 2026-12-08)

From the child policies in the same sheet: most hotels let **under 5s stay free** in the
parents' room (Hilldale, Tea Bush, Lagoon, South Lake / South Beach; Blackpool and Sayura
under 6; Misthill 3 and under; KK under 4). Ages 5 to 11 pay a supplement with an extra bed:
South Lake / South Beach USD 25 HB, Lagoon 50% of meals + USD 15 bed, Blackpool child 6-12
USD 35 HB, Galle Face extra bed USD 25 (one child 5-11 free sharing a bed). Basis: USD 25 a night
(Comfort) and USD 45 (Premium), + 15% margin, 1 USD = 94.85 INR.

| Child 5 to 11, extra bed, HB | Comfort | Premium |
|---|---|---|
| 8 nights | Rs 22,000 | Rs 39,000 |
| each night added / removed | Rs 2,700 | Rs 4,900 |

12 and over pay the adult price. Up to 2 children per room with the parents; more goes to the
expert. Since 2026-12-08 the bot payment link covers them too: mytriplama.com `quoteTotalInr` prices
children 5 to 11 from `SRI_LANKA_CHILD_PRICING` (same figures) and refuses only more such
children than adults. Under 5s go in the paylink as infants (free).
Classic was dropped on 2026-12-08: the bot offers Comfort and Premium only.
