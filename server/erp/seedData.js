// overdueDays seeds an OPENING invoice whose due date is that many days before "today" (IST);
// from then on ageing is computed from due dates, so it grows naturally day by day.
// Realistic Tier-2/3 wholesale (Odisha / Hindi-belt) dataset.
// Prices are GST-inclusive wholesale rates, as quoted at the counter. costPrice = purchase cost,
// floorPrice = lowest rate the owner allows at the counter (margin guardrail).
// Numbers match the demo script: Gupta Stores ₹45,000 due, 32 days overdue, ₹50,000 limit;
// Mustard Oil carton ₹920, 120 in stock -> 20 cartons = ₹18,400.

export const BUYERS = [
  {
    id: 'BUY-01', name: 'Gupta Stores', phone: '+919437000101', preferredLanguage: 'hi',
    aliases: ['Gupta Stores', 'Gupta Store', 'Gupta Ji', 'Gupta Kirana', 'Gupta', 'गुप्ता स्टोर्स', 'गुप्ता जी'],
    creditLimit: 50000, currentDue: 45000, overdueDays: 32, creditDays: 15, stateCode: '21', gstin: '21AAFPG1234K1Z2',
  },
  {
    id: 'BUY-02', name: 'Ramesh Traders', phone: '+919437000102', preferredLanguage: 'hi',
    aliases: ['Ramesh Traders', 'Ramesh Trader', 'Ramesh Bhai', 'Ramesh', 'रमेश ट्रेडर्स', 'ରମେଶ ଟ୍ରେଡର୍ସ'],
    creditLimit: 200000, currentDue: 38000, overdueDays: 12, creditDays: 30, stateCode: '21', gstin: '21AAKFR5678L1Z9',
  },
  {
    id: 'BUY-03', name: 'Mahapatra Kirana', phone: '+919437000103', preferredLanguage: 'or',
    aliases: ['Mahapatra Kirana', 'Mahapatra Babu', 'Mahapatra', 'Mohapatra', 'ମହାପାତ୍ର କିରାଣା', 'ମହାପାତ୍ର'],
    creditLimit: 60000, currentDue: 8000, overdueDays: 5, creditDays: 15, stateCode: '21', gstin: '',
  },
  {
    id: 'BUY-04', name: 'Lakshmi Provisions', phone: '+919437000104', preferredLanguage: 'en',
    aliases: ['Lakshmi Provisions', 'Laxmi Provisions', 'Lakshmi Store', 'Lakshmi', 'Laxmi', 'लक्ष्मी प्रोविजन्स', 'ଲକ୍ଷ୍ମୀ'],
    creditLimit: 80000, currentDue: 0, overdueDays: 0, creditDays: 21, stateCode: '37', gstin: '37AABCL9012M1Z4', // Andhra Pradesh -> IGST
  },
  {
    id: 'BUY-05', name: 'Sharma General Store', phone: '+919437000105', preferredLanguage: 'hi',
    aliases: ['Sharma General Store', 'Sharma Store', 'Sharma Ji', 'Sharma', 'शर्मा जनरल स्टोर', 'शर्मा जी'],
    creditLimit: 30000, currentDue: 34000, overdueDays: 74, creditDays: 15, stateCode: '21', gstin: '',
  },
];

export const INVENTORY = [
  {
    skuId: 'SKU-OIL-15', name: 'Mustard Oil (15L Carton)', unit: 'carton', unitFamily: 'carton',
    aliases: ['mustard oil', 'sarso tel', 'sarson ka tel', 'sarson tel', 'kachi ghani', 'tel', 'sorisa tela', 'tela', 'tel peti', 'oil', 'सरसों तेल', 'सरसों का तेल', 'ସୋରିଷ ତେଲ'],
    conversions: {}, unitPrice: 920, stockQty: 120, reorderThreshold: 25, hsn: '1514', gstRate: 5, costPrice: 820, floorPrice: 880,
  },
  {
    skuId: 'SKU-RICE-BAS', name: 'Basmati Rice (25kg Bora)', unit: 'bora', unitFamily: 'sack',
    aliases: ['basmati rice', 'basmati', 'basmati chawal', 'rice', 'chawal', 'chaawal', 'chaula', 'chaul', 'basmati chaula', 'बासमती', 'बासमती चावल', 'चावल', 'ବାସମତୀ ଚାଉଳ', 'ଚାଉଳ'],
    conversions: { quintal: 4, kg: 1 / 25 }, unitPrice: 2400, stockQty: 140, reorderThreshold: 30, hsn: '1006', gstRate: 5, costPrice: 2180, floorPrice: 2300,
  },
  {
    skuId: 'SKU-ATTA-50', name: 'Chakki Atta (50kg Bora)', unit: 'bora', unitFamily: 'sack',
    aliases: ['atta', 'chakki atta', 'gehun atta', 'gehu ka atta', 'wheat flour', 'flour', 'आटा', 'चक्की आटा', 'ଅଟା'],
    conversions: { quintal: 2, kg: 1 / 50 }, unitPrice: 1700, stockQty: 60, reorderThreshold: 20, hsn: '1101', gstRate: 5, costPrice: 1540, floorPrice: 1620,
  },
  {
    skuId: 'SKU-SUGAR-50', name: 'Sugar (50kg Bora)', unit: 'bora', unitFamily: 'sack',
    aliases: ['sugar', 'cheeni', 'chini', 'shakkar', 'chinni', 'chini bosta', 'चीनी', 'शक्कर', 'ଚିନି'],
    conversions: { quintal: 2, kg: 1 / 50 }, unitPrice: 2150, stockQty: 22, reorderThreshold: 25, hsn: '1701', gstRate: 5, costPrice: 1960, floorPrice: 2080,
  },
  {
    skuId: 'SKU-DAL-30', name: 'Toor Dal (30kg Katta)', unit: 'katta', unitFamily: 'sack',
    aliases: ['toor dal', 'tur dal', 'tuvar dal', 'arhar dal', 'arhar', 'dal', 'daal', 'harada dali', 'dali', 'अरहर दाल', 'तूर दाल', 'दाल', 'ହରଡ଼ ଡାଲି', 'ଡାଲି'],
    conversions: { quintal: 100 / 30, kg: 1 / 30 }, unitPrice: 3600, stockQty: 45, reorderThreshold: 15, hsn: '0713', gstRate: 5, costPrice: 3300, floorPrice: 3450,
  },
  {
    skuId: 'SKU-GHEE-15', name: 'Desi Ghee (15kg Tin)', unit: 'tin', unitFamily: 'tin',
    aliases: ['desi ghee', 'ghee', 'ghi', 'ghia', 'cow ghee', 'घी', 'देसी घी', 'ଘିଅ'],
    conversions: { kg: 1 / 15 }, unitPrice: 8200, stockQty: 18, reorderThreshold: 10, hsn: '0405', gstRate: 12, costPrice: 7500, floorPrice: 7900,
  },
];
